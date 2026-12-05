type Waiting<Frame> = {
	readonly resolve: (frame: Frame) => void;
	readonly reject: (error: Error) => void;
};

/**
 * The frames a test client received, in order: `next()` hands out the oldest
 * one not handed out yet, or waits for the next to arrive, so a test awaits a
 * frame it can see instead of a duration.
 */
export class ReceivedFrames<Frame> {
	readonly #received: Frame[] = [];
	readonly #waiting: Waiting<Frame>[] = [];
	#closed: Error | null = null;

	receive(frame: Frame): void {
		const waiting = this.#waiting.shift();
		if (waiting === undefined) this.#received.push(frame);
		else waiting.resolve(frame);
	}

	/** Every later `next()` without a frame left rejects with `error`. */
	close(error: Error): void {
		this.#closed = error;
		for (const waiting of this.#waiting.splice(0)) waiting.reject(error);
	}

	next(): Promise<Frame> {
		const received = this.#received.shift();
		if (received !== undefined) return Promise.resolve(received);
		if (this.#closed !== null) return Promise.reject(this.#closed);
		return new Promise((resolve, reject) =>
			this.#waiting.push({ resolve, reject }),
		);
	}
}
