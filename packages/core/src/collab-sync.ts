import * as Y from "yjs";
import {
	type AddressedObject,
	base64Of,
	bytesOfBase64,
	type ClientFrame,
	fitsClientFrame,
	type ServerFrame,
} from "./realtime-frames.ts";

export type DocumentFrame = Extract<
	ServerFrame,
	{
		readonly type:
			| "document_opened"
			| "document_edited"
			| "document_refused"
			| "document_ended";
	}
>;

export function isDocumentFrame(frame: ServerFrame): frame is DocumentFrame {
	switch (frame.type) {
		case "document_opened":
		case "document_edited":
		case "document_refused":
		case "document_ended":
			return true;
		case "subscribed":
		case "refused":
		case "message":
		case "ended":
		case "presence":
		case "presence_refused":
		case "presence_ended":
			return false;
	}
}

const RECEIVED = Symbol("received from the instance");

type DeletedRange = { readonly clock: number; readonly len: number };

function isCovered(
	range: DeletedRange,
	known: readonly DeletedRange[],
): boolean {
	const end = range.clock + range.len;
	let clock = range.clock;
	for (const deleted of known) {
		if (deleted.clock > clock) return false;
		clock = Math.max(clock, deleted.clock + deleted.len);
		if (clock >= end) return true;
	}
	return clock >= end;
}

function hasNewChanges(missing: Uint8Array, instance: Uint8Array): boolean {
	const { structs, ds } = Y.decodeUpdate(missing);
	if (structs.length > 0) return true;
	const known = Y.decodeUpdate(instance).ds.clients;
	for (const [client, ranges] of ds.clients) {
		const knownRanges = (known.get(client) ?? []).toSorted(
			(left, right) => left.clock - right.clock,
		);
		if (!ranges.every((range) => isCovered(range, knownRanges))) return true;
	}
	return false;
}

export class CollabDocumentSync {
	#doc = new Y.Doc();
	#documentId: string | null = null;
	readonly #addressed: AddressedObject;
	readonly #send: (frame: ClientFrame) => void;
	readonly #onEditTooLarge: () => void;
	#sendsEdits = false;

	constructor(
		addressed: AddressedObject,
		send: (frame: ClientFrame) => void,
		onEditTooLarge: () => void,
	) {
		this.#addressed = addressed;
		this.#send = send;
		this.#onEditTooLarge = onEditTooLarge;
		this.#doc.on("update", this.#sendLocal);
	}

	/**
	 * The synchronized Yjs document. Replaced by a fresh one holding the stored
	 * state once the instance opens the object as another stored document than
	 * the one this state came from, as after a restored Snapshot (ADR-0081).
	 */
	get doc(): Y.Doc {
		return this.#doc;
	}

	openFrame(): ClientFrame {
		this.#sendsEdits = false;
		return {
			type: "open_document",
			...this.#addressed,
			stateVector: base64Of(Y.encodeStateVector(this.#doc)),
			...this.#addressedDocument(),
		};
	}

	closeFrame(): ClientFrame {
		return { type: "close_document", ...this.#addressed };
	}

	receive(frame: DocumentFrame): void {
		switch (frame.type) {
			case "document_opened": {
				const update = bytesOfBase64(frame.update);
				const documentId = frame.documentId ?? null;
				const isReplaced =
					this.#documentId !== null && documentId !== this.#documentId;
				this.#documentId = documentId;
				if (isReplaced) this.#replaceDoc();
				Y.applyUpdate(this.#doc, update, RECEIVED);
				this.#sendsEdits = frame.editable;
				if (!frame.editable || isReplaced) return;
				const missing = Y.encodeStateAsUpdate(
					this.#doc,
					bytesOfBase64(frame.stateVector),
				);
				if (hasNewChanges(missing, update)) this.#sendEdit(missing);
				return;
			}
			case "document_edited":
				Y.applyUpdate(this.#doc, bytesOfBase64(frame.update), RECEIVED);
				return;
			case "document_refused":
			case "document_ended":
				this.#sendsEdits = false;
		}
	}

	stop(): void {
		this.#sendsEdits = false;
		this.#doc.off("update", this.#sendLocal);
	}

	// A Yjs document cannot forget updates it applied, so the state of a
	// replaced stored document lives on only in a new one.
	#replaceDoc(): void {
		this.#doc.off("update", this.#sendLocal);
		this.#doc = new Y.Doc();
		this.#doc.on("update", this.#sendLocal);
	}

	#addressedDocument(): { readonly documentId?: string } {
		return this.#documentId === null ? {} : { documentId: this.#documentId };
	}

	readonly #sendLocal = (update: Uint8Array, origin: unknown): void => {
		if (origin === RECEIVED || !this.#sendsEdits) return;
		this.#sendEdit(update);
	};

	#sendEdit(update: Uint8Array): void {
		const edit: ClientFrame = {
			type: "edit_document",
			...this.#addressed,
			update: base64Of(update),
			...this.#addressedDocument(),
		};
		if (fitsClientFrame(edit)) {
			this.#send(edit);
			return;
		}
		this.#sendsEdits = false;
		this.#onEditTooLarge();
	}
}
