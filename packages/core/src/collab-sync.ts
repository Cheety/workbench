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

/** Marks the updates the client receives, so that it does not send them back. */
const RECEIVED = Symbol("received from the instance");

type DeletedRange = { readonly clock: number; readonly len: number };

/** `known` is sorted by clock. */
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

/**
 * Whether `missing` carries what the instance lacks. An update always
 * carries the whole delete set of its document, so its deletions count only
 * where the instance's update does not already carry them.
 */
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

/**
 * The client's side of a collab document: a Yjs document that it keeps in
 * step with the stored one over the frames of the realtime WebSocket. Local
 * changes go out as `edit_document` once the document is opened for editing;
 * what the client changed before, it sends after `document_opened`. Opened
 * read-only, local changes stay local. A change too large for one frame it
 * does not send, since the instance would close the WebSocket and the client
 * would send it again after each reconnect; it stops sending and calls
 * `onEditTooLarge` instead.
 */
export class CollabDocumentSync {
	readonly doc = new Y.Doc();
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
		this.doc.on("update", this.#sendLocal);
	}

	/** The frame that opens the document, or opens it again after a break. */
	openFrame(): ClientFrame {
		this.#sendsEdits = false;
		return {
			type: "open_document",
			...this.#addressed,
			stateVector: base64Of(Y.encodeStateVector(this.doc)),
		};
	}

	closeFrame(): ClientFrame {
		return { type: "close_document", ...this.#addressed };
	}

	receive(frame: DocumentFrame): void {
		switch (frame.type) {
			case "document_opened": {
				const update = bytesOfBase64(frame.update);
				Y.applyUpdate(this.doc, update, RECEIVED);
				this.#sendsEdits = frame.editable;
				if (!frame.editable) return;
				const missing = Y.encodeStateAsUpdate(
					this.doc,
					bytesOfBase64(frame.stateVector),
				);
				if (hasNewChanges(missing, update)) this.#sendEdit(missing);
				return;
			}
			case "document_edited":
				Y.applyUpdate(this.doc, bytesOfBase64(frame.update), RECEIVED);
				return;
			case "document_refused":
			case "document_ended":
				this.#sendsEdits = false;
		}
	}

	stop(): void {
		this.#sendsEdits = false;
		this.doc.off("update", this.#sendLocal);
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
		};
		if (fitsClientFrame(edit)) {
			this.#send(edit);
			return;
		}
		this.#sendsEdits = false;
		this.#onEditTooLarge();
	}
}
