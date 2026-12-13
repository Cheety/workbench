import type { ObjectPresence, ObjectRef, PresenceState } from "@workbench/sdk";
import type {
	ChannelSubscriber,
	DocumentSession,
	DocumentStatus,
	PresenceObserver,
	PresenceSession,
	WorkspaceId,
} from "@workbench/sdk/client";
import { CollabDocumentSync, type DocumentFrame } from "../collab-sync.ts";
import type { SetTimer } from "../hook-timeout.ts";
import { isRecord } from "../is-record.ts";
import { parseJsonText } from "../json-text.ts";
import {
	type AddressedObject,
	type ClientFrame,
	channelKeyOf,
	type DocumentRefusal,
	MAX_PRESENCES_PER_CONNECTION,
	objectKeyOf,
	type PresenceRefusal,
	type RealtimeEnd,
	type ServerFrame,
	serverFrameSchema,
} from "../realtime-frames.ts";

const REALTIME_PATH = "/api/realtime";

const FIRST_RECONNECT_DELAY_MS = 1_000;

const MAX_RECONNECT_DELAY_MS = 30_000;

export type SocketEvents = {
	readonly onOpen: () => void;
	readonly onMessage: (text: string) => void;
	readonly onClose: () => void;
};

export type ChannelSocket = {
	send(text: string): void;
	close(): void;
};

export type OpenSocket = (events: SocketEvents) => ChannelSocket;

/** Opens new realtime channels to the instance; the caller closes them. */
export type OpenChannels = () => RealtimeChannels;

export type Reconnection = {
	readonly setTimer: SetTimer;
	readonly random: () => number;
	readonly firstDelayMs: number;
	readonly maxDelayMs: number;
};

const RESUBSCRIBES_AFTER: Record<RealtimeEnd, boolean> = {
	interrupted: true,
	access_revoked: false,
};

const HOLDS_OBJECT_AFTER: Record<PresenceRefusal, boolean> = {
	invalid_object: false,
	workspace_not_found: false,
	workspace_outside_token_scope: false,
	too_many_presences: false,
	access_check_overtaken: false,
	object_full: false,
	state_too_large: true,
	too_many_presences_of_actor: false,
};

type Channel = {
	readonly workspace: WorkspaceId;
	readonly channel: string;
	readonly listeners: Set<ChannelSubscriber>;
	isSubscribed: boolean;
};

type DocumentEntry = {
	readonly onStatus: (status: DocumentStatus) => void;
};

type HeldDocument = {
	readonly sync: CollabDocumentSync;
	readonly entries: Set<DocumentEntry>;
	openedAs: DocumentStatus | null;
};

const STATUS_AFTER_REFUSAL: Record<DocumentRefusal, DocumentStatus | null> = {
	invalid_object: "refused",
	invalid_state_vector: "refused",
	workspace_not_found: "refused",
	workspace_outside_token_scope: "refused",
	too_many_documents: "refused",
	access_check_overtaken: "refused",
	document_not_found: "refused",
	document_not_open: "refused",
	invalid_update: "refused",
	document_full: "full",
	missing_right: "refused",
	document_replaced: null,
};

const STATUS_AFTER_END: Record<RealtimeEnd, DocumentStatus | null> = {
	interrupted: null,
	access_revoked: "ended",
};

type PresenceEntry = {
	readonly onPresence: PresenceObserver;
};

type HeldObject = {
	readonly workspace: WorkspaceId;
	readonly object: ObjectRef;
	state: PresenceState;
	present: readonly ObjectPresence[] | null;
	readonly entries: Set<PresenceEntry>;
};

function sameJsonValue(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right))
		return (
			left.length === right.length &&
			left.every((item: unknown, index) => sameJsonValue(item, right[index]))
		);
	if (!isRecord(left) || !isRecord(right)) return false;
	const leftKeys = Object.keys(left);
	if (leftKeys.length !== Object.keys(right).length) return false;
	return leftKeys.every(
		(key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]),
	);
}

function samePresenceState(left: PresenceState, right: PresenceState): boolean {
	return (
		sameJsonValue(left.cursor, right.cursor) &&
		sameJsonValue(left.selection, right.selection)
	);
}

function forgetPresence(held: HeldObject): void {
	if (held.present === null) return;
	held.present = null;
	for (const entry of held.entries) entry.onPresence([]);
}

export class RealtimeChannels {
	readonly #open: OpenSocket;
	readonly #reconnection: Reconnection;
	readonly #channels = new Map<string, Channel>();
	readonly #objects = new Map<string, HeldObject>();
	readonly #dropped = new Set<string>();
	readonly #documents = new Map<string, HeldDocument>();
	readonly #reconnectWatchers = new Set<() => void>();
	#socket: ChannelSocket | null = null;
	#isOpen = false;
	#isClosed = false;
	#cancelReconnect: (() => void) | null = null;
	#failedReconnects = 0;
	#wasLost = false;

	constructor(open: OpenSocket, reconnection: Reconnection) {
		this.#open = open;
		this.#reconnection = reconnection;
	}

	subscribe(
		workspace: WorkspaceId,
		channel: string,
		listener: ChannelSubscriber,
	): () => void {
		const key = channelKeyOf({ workspace, channel });
		const held = this.#channels.get(key);
		if (held === undefined) {
			this.#channels.set(key, {
				workspace,
				channel,
				listeners: new Set([listener]),
				isSubscribed: false,
			});
			this.#send({ type: "subscribe", workspace, channel });
			this.#connect();
		} else {
			held.listeners.add(listener);
			if (held.isSubscribed) listener.onSubscribed();
		}
		return () => this.#leave(key, listener);
	}

	enter(
		workspace: WorkspaceId,
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceObserver,
	): PresenceSession {
		const key = objectKeyOf({ workspace, object });
		const entry: PresenceEntry = { onPresence };
		const held = this.#objects.get(key);
		if (held === undefined) {
			const created: HeldObject = {
				workspace,
				object,
				state: initial,
				present: null,
				entries: new Set([entry]),
			};
			this.#objects.set(key, created);
			this.#dropped.delete(key);
			this.#send({ type: "enter", workspace, object, ...initial });
			this.#connect();
			return this.#presenceSession(key, created, entry);
		}
		held.entries.add(entry);
		if (!samePresenceState(held.state, initial)) {
			held.state = initial;
			this.#send({ type: "enter", workspace, object, ...initial });
		}
		if (held.present !== null) onPresence(held.present);
		return this.#presenceSession(key, held, entry);
	}

	openDocument(
		workspace: WorkspaceId,
		object: ObjectRef,
		onStatus: (status: DocumentStatus) => void,
	): DocumentSession {
		const key = objectKeyOf({ workspace, object });
		const entry: DocumentEntry = { onStatus };
		const existing = this.#documents.get(key);
		const held = existing ?? {
			sync: this.#documentSync(key, { workspace, object }),
			entries: new Set<DocumentEntry>(),
			openedAs: null,
		};
		held.entries.add(entry);
		if (existing === undefined) {
			this.#documents.set(key, held);
			this.#send(held.sync.openFrame());
			this.#connect();
		} else if (held.openedAs !== null) onStatus(held.openedAs);
		return {
			get doc() {
				return held.sync.doc;
			},
			close: () => {
				if (this.#documents.get(key) !== held) return;
				held.entries.delete(entry);
				if (held.entries.size > 0) return;
				this.#documents.delete(key);
				held.sync.stop();
				this.#send(held.sync.closeFrame());
			},
		};
	}

	watchReconnects(onReconnected: () => void): () => void {
		const watcher = () => onReconnected();
		this.#reconnectWatchers.add(watcher);
		this.#connect();
		return () => this.#reconnectWatchers.delete(watcher);
	}

	close(): void {
		this.#isClosed = true;
		this.#cancelReconnect?.();
		this.#socket?.close();
		this.#socket = null;
	}

	#documentSync(key: string, addressed: AddressedObject): CollabDocumentSync {
		const sync = new CollabDocumentSync(
			addressed,
			(frame) => this.#send(frame),
			() => {
				const held = this.#documents.get(key);
				if (held?.sync !== sync) return;
				this.#send(sync.closeFrame());
				this.#endDocument(key, held, "full");
			},
		);
		return sync;
	}

	#drop(key: string, held: HeldObject): void {
		this.#objects.delete(key);
		this.#dropped.add(key);
		const [oldest] = this.#dropped;
		if (
			oldest !== undefined &&
			this.#dropped.size > MAX_PRESENCES_PER_CONNECTION
		)
			this.#dropped.delete(oldest);
		forgetPresence(held);
	}

	#presenceSession(
		key: string,
		held: HeldObject,
		entry: PresenceEntry,
	): PresenceSession {
		return {
			update: (state) => {
				if (this.#objects.get(key) !== held || !held.entries.has(entry)) return;
				held.state = state;
				this.#send({
					type: "enter",
					workspace: held.workspace,
					object: held.object,
					...state,
				});
			},
			leave: () => {
				if (this.#objects.get(key) !== held) return;
				held.entries.delete(entry);
				if (held.entries.size > 0) return;
				this.#objects.delete(key);
				this.#send({
					type: "leave",
					workspace: held.workspace,
					object: held.object,
				});
			},
		};
	}

	#leave(key: string, listener: ChannelSubscriber): void {
		const held = this.#channels.get(key);
		if (held === undefined) return;
		held.listeners.delete(listener);
		if (held.listeners.size > 0) return;
		this.#channels.delete(key);
		this.#send({
			type: "unsubscribe",
			workspace: held.workspace,
			channel: held.channel,
		});
	}

	#connect(): void {
		if (this.#socket !== null || this.#isClosed) return;
		this.#cancelReconnect = null;
		this.#socket = this.#open({
			onOpen: () => {
				this.#isOpen = true;
				this.#failedReconnects = 0;
				for (const { workspace, channel } of this.#channels.values())
					this.#send({ type: "subscribe", workspace, channel });
				for (const { workspace, object, state } of this.#objects.values())
					this.#send({ type: "enter", workspace, object, ...state });
				for (const { sync } of this.#documents.values())
					this.#send(sync.openFrame());
				if (!this.#wasLost) return;
				this.#wasLost = false;
				for (const watcher of this.#reconnectWatchers) watcher();
			},
			onMessage: (text) => this.#receive(text),
			onClose: () => this.#lost(),
		});
	}

	#lost(): void {
		this.#socket = null;
		this.#isOpen = false;
		this.#wasLost = true;
		this.#dropped.clear();
		for (const held of this.#channels.values()) held.isSubscribed = false;
		for (const held of this.#objects.values()) forgetPresence(held);
		for (const held of this.#documents.values()) held.openedAs = null;
		if (
			this.#isClosed ||
			(this.#channels.size === 0 &&
				this.#objects.size === 0 &&
				this.#documents.size === 0 &&
				this.#reconnectWatchers.size === 0)
		)
			return;
		this.#cancelReconnect = this.#reconnection.setTimer(
			() => this.#connect(),
			this.#reconnectDelayMs(),
		);
		this.#failedReconnects += 1;
	}

	#reconnectDelayMs(): number {
		const { random, firstDelayMs, maxDelayMs } = this.#reconnection;
		const delayMs = Math.min(
			maxDelayMs,
			firstDelayMs * 2 ** this.#failedReconnects,
		);
		return Math.floor(random() * delayMs);
	}

	#send(frame: ClientFrame): void {
		if (this.#isOpen) this.#socket?.send(JSON.stringify(frame));
	}

	#receive(text: string): void {
		const json = parseJsonText(text);
		const parsed = serverFrameSchema.safeParse(
			json.parsed ? json.value : undefined,
		);
		if (!parsed.success) return;
		this.#dispatch(parsed.data);
	}

	#dispatch(frame: ServerFrame): void {
		switch (frame.type) {
			case "subscribed":
			case "refused":
			case "message":
			case "ended":
				this.#receiveChannel(frame);
				return;
			case "presence":
			case "presence_refused":
			case "presence_ended":
				this.#receivePresence(frame);
				return;
			case "document_opened":
			case "document_edited":
			case "document_refused":
			case "document_ended":
				this.#receiveDocument(frame);
		}
	}

	#receiveChannel(
		frame: Extract<
			ServerFrame,
			{ readonly type: "subscribed" | "refused" | "message" | "ended" }
		>,
	): void {
		const key = channelKeyOf(frame);
		const held = this.#channels.get(key);
		if (held === undefined) return;
		switch (frame.type) {
			case "subscribed":
				held.isSubscribed = true;
				for (const listener of held.listeners) listener.onSubscribed();
				return;
			case "message":
				for (const listener of held.listeners)
					listener.onMessage(frame.payload);
				return;
			case "refused":
				this.#channels.delete(key);
				return;
			case "ended":
				if (!RESUBSCRIBES_AFTER[frame.reason]) {
					this.#channels.delete(key);
					return;
				}
				held.isSubscribed = false;
				this.#send({
					type: "subscribe",
					workspace: held.workspace,
					channel: held.channel,
				});
		}
	}

	#receiveDocument(frame: DocumentFrame): void {
		const key = objectKeyOf(frame);
		const held = this.#documents.get(key);
		if (held === undefined) return;
		held.sync.receive(frame);
		if (this.#documents.get(key) !== held) return;
		switch (frame.type) {
			case "document_opened": {
				const status = frame.editable ? "opened" : "read_only";
				held.openedAs = status;
				for (const entry of held.entries) entry.onStatus(status);
				return;
			}
			case "document_edited":
				return;
			case "document_refused":
				this.#endOrReopenDocument(
					key,
					held,
					STATUS_AFTER_REFUSAL[frame.reason],
				);
				return;
			case "document_ended":
				this.#endOrReopenDocument(key, held, STATUS_AFTER_END[frame.reason]);
		}
	}

	#endOrReopenDocument(
		key: string,
		held: HeldDocument,
		status: DocumentStatus | null,
	): void {
		if (status !== null) {
			this.#endDocument(key, held, status);
			return;
		}
		held.openedAs = null;
		this.#send(held.sync.openFrame());
	}

	#endDocument(key: string, held: HeldDocument, status: DocumentStatus): void {
		this.#documents.delete(key);
		held.sync.stop();
		for (const entry of held.entries) entry.onStatus(status);
	}

	#receivePresence(
		frame: Extract<
			ServerFrame,
			{ readonly type: "presence" | "presence_refused" | "presence_ended" }
		>,
	): void {
		const key = objectKeyOf(frame);
		const held = this.#objects.get(key);
		if (held === undefined) {
			if (frame.type === "presence" && this.#dropped.delete(key))
				this.#send({
					type: "leave",
					workspace: frame.workspace,
					object: frame.object,
				});
			return;
		}
		switch (frame.type) {
			case "presence":
				held.present = frame.present;
				for (const entry of held.entries) entry.onPresence(frame.present);
				return;
			case "presence_refused":
				if (HOLDS_OBJECT_AFTER[frame.reason]) {
					forgetPresence(held);
					return;
				}
				this.#drop(key, held);
				return;
			case "presence_ended":
				if (!RESUBSCRIBES_AFTER[frame.reason]) {
					this.#drop(key, held);
					return;
				}
				this.#send({
					type: "enter",
					workspace: held.workspace,
					object: held.object,
					...held.state,
				});
				forgetPresence(held);
		}
	}
}

function openBrowserSocket(events: SocketEvents): ChannelSocket {
	const url = new URL(REALTIME_PATH, window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const socket = new WebSocket(url);
	socket.addEventListener("open", () => events.onOpen());
	socket.addEventListener("message", (event) =>
		events.onMessage(String(event.data)),
	);
	socket.addEventListener("close", () => events.onClose());
	return { send: (text) => socket.send(text), close: () => socket.close() };
}

/**
 * The realtime channels of the browser to the instance of the page, which
 * wait for their reconnects with `setTimer` and spread them with `random`, a
 * number in [0, 1).
 */
export function browserChannels({
	setTimer,
	random,
}: Pick<Reconnection, "setTimer" | "random">): RealtimeChannels {
	return new RealtimeChannels(openBrowserSocket, {
		setTimer,
		random,
		firstDelayMs: FIRST_RECONNECT_DELAY_MS,
		maxDelayMs: MAX_RECONNECT_DELAY_MS,
	});
}
