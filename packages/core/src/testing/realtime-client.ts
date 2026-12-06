import type { ObjectRef, PresenceState } from "@workbench/sdk";
import { ReceivedFrames } from "./received-frames.ts";

export class RealtimeClientClosedError extends Error {
	constructor(code: number) {
		super(`the realtime connection closed with code ${code}`);
		this.name = "RealtimeClientClosedError";
	}
}

export class RealtimeClient {
	readonly #socket: WebSocket;
	readonly #frames = new ReceivedFrames<unknown>();

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => {
			const frame: unknown = JSON.parse(String(event.data));
			this.#frames.receive(frame);
		});
		socket.addEventListener("close", (event) => {
			this.#frames.close(new RealtimeClientClosedError(event.code));
		});
	}

	static connect(
		url: string,
		headers: Record<string, string>,
	): Promise<RealtimeClient> {
		const socket = new WebSocket(url, { headers });
		return new Promise((resolve, reject) => {
			const opened = () => {
				socket.removeEventListener("error", failed);
				resolve(new RealtimeClient(socket));
			};
			const failed = () => {
				socket.removeEventListener("open", opened);
				reject(new RealtimeClientClosedError(0));
			};
			socket.addEventListener("open", opened, { once: true });
			socket.addEventListener("error", failed, { once: true });
		});
	}

	send(frame: unknown): void {
		this.#socket.send(JSON.stringify(frame));
	}

	subscribe(workspace: string, channel: string): Promise<unknown> {
		this.send({ type: "subscribe", workspace, channel });
		return this.next();
	}

	enter(
		workspace: string,
		object: ObjectRef,
		state: PresenceState,
	): Promise<unknown> {
		this.send({ type: "enter", workspace, object, ...state });
		return this.next();
	}

	leave(workspace: string, object: ObjectRef): void {
		this.send({ type: "leave", workspace, object });
	}

	next(): Promise<unknown> {
		return this.#frames.next();
	}

	close(): void {
		this.#socket.close();
	}
}
