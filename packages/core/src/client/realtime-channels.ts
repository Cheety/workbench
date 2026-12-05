import type { ChannelListener } from "@workbench/sdk/client";
import { z } from "zod";
import { type SetTimer, setSystemTimer } from "../hook-timeout.ts";

const REALTIME_PATH = "/api/realtime";

const RECONNECT_DELAY_MS = 2_000;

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

export type Reconnection = {
	readonly setTimer: SetTimer;
	readonly delayMs: number;
};

const addressed = { workspace: z.string(), channel: z.string() };

const serverFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("subscribed"), ...addressed }),
	z.object({ type: z.literal("refused"), ...addressed }),
	z.object({ type: z.literal("message"), ...addressed, payload: z.json() }),
	z.object({
		type: z.literal("ended"),
		...addressed,
		reason: z.string(),
	}),
]);

const INTERRUPTED = "interrupted";

type Channel = {
	readonly workspace: string;
	readonly channel: string;
	readonly listeners: Set<ChannelListener>;
	isSubscribed: boolean;
};

function keyOf(workspace: string, channel: string): string {
	return `${workspace} ${channel}`;
}

/**
 * The channels the views of the shell subscribe to, over one WebSocket that
 * opens with the first subscription. A channel that several views hold is
 * subscribed once; a lost socket opens again after a delay and subscribes
 * every channel anew.
 */
export class RealtimeChannels {
	readonly #open: OpenSocket;
	readonly #reconnection: Reconnection;
	readonly #channels = new Map<string, Channel>();
	#socket: ChannelSocket | null = null;
	#isOpen = false;
	#isClosed = false;
	#cancelReconnect: (() => void) | null = null;

	constructor(open: OpenSocket, reconnection: Reconnection) {
		this.#open = open;
		this.#reconnection = reconnection;
	}

	subscribe(
		workspace: string,
		channel: string,
		listener: ChannelListener,
	): () => void {
		const key = keyOf(workspace, channel);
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

	close(): void {
		this.#isClosed = true;
		this.#cancelReconnect?.();
		this.#socket?.close();
		this.#socket = null;
	}

	#leave(key: string, listener: ChannelListener): void {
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
				for (const { workspace, channel } of this.#channels.values())
					this.#send({ type: "subscribe", workspace, channel });
			},
			onMessage: (text) => this.#receive(text),
			onClose: () => this.#lost(),
		});
	}

	#lost(): void {
		this.#socket = null;
		this.#isOpen = false;
		for (const held of this.#channels.values()) held.isSubscribed = false;
		if (this.#isClosed || this.#channels.size === 0) return;
		this.#cancelReconnect = this.#reconnection.setTimer(
			() => this.#connect(),
			this.#reconnection.delayMs,
		);
	}

	#send(frame: unknown): void {
		if (this.#isOpen) this.#socket?.send(JSON.stringify(frame));
	}

	#receive(text: string): void {
		const parsed = serverFrameSchema.safeParse(JSON.parse(text));
		if (!parsed.success) return;
		const frame = parsed.data;
		const held = this.#channels.get(keyOf(frame.workspace, frame.channel));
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
				held.isSubscribed = false;
				return;
			case "ended":
				held.isSubscribed = false;
				if (frame.reason === INTERRUPTED)
					this.#send({
						type: "subscribe",
						workspace: held.workspace,
						channel: held.channel,
					});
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

/** The channels of the shell in a browser, over its session cookie. */
export function browserChannels(): RealtimeChannels {
	return new RealtimeChannels(openBrowserSocket, {
		setTimer: setSystemTimer,
		delayMs: RECONNECT_DELAY_MS,
	});
}
