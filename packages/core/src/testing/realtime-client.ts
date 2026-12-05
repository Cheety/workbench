export class RealtimeClientClosedError extends Error {
	constructor(code: number) {
		super(`the realtime connection closed with code ${code}`);
		this.name = "RealtimeClientClosedError";
	}
}

type Waiting = {
	readonly resolve: (frame: unknown) => void;
	readonly reject: (error: Error) => void;
};

/**
 * A client of the realtime endpoint for tests: it keeps every frame the
 * server sends, in order, and hands them out one at a time, waiting for the
 * next one if none has arrived yet.
 */
export class RealtimeClient {
	readonly #socket: WebSocket;
	readonly #received: unknown[] = [];
	readonly #waiting: Waiting[] = [];
	#closed: RealtimeClientClosedError | null = null;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.addEventListener("message", (event) => {
			const frame: unknown = JSON.parse(String(event.data));
			const waiting = this.#waiting.shift();
			if (waiting === undefined) this.#received.push(frame);
			else waiting.resolve(frame);
		});
		socket.addEventListener("close", (event) => {
			this.#closed = new RealtimeClientClosedError(event.code);
			for (const waiting of this.#waiting.splice(0))
				waiting.reject(this.#closed);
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

	next(): Promise<unknown> {
		if (this.#received.length > 0)
			return Promise.resolve(this.#received.shift());
		if (this.#closed !== null) return Promise.reject(this.#closed);
		return new Promise((resolve, reject) =>
			this.#waiting.push({ resolve, reject }),
		);
	}

	close(): void {
		this.#socket.close();
	}
}
