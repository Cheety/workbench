/**
 * Saves the arrangements a user makes one at a time: a change during a save
 * in flight waits for it, and of several such changes only the latest is
 * saved. An arrangement equal to the one saved last is not saved again.
 */
export class LayoutSaving<Arrangement> {
	readonly #save: (arrangement: Arrangement) => Promise<void>;
	readonly #onFailed: (error: unknown) => void;
	#isSaving = false;
	#waiting: { readonly arrangement: Arrangement } | null = null;
	#lastSaved: string | null = null;

	constructor(
		save: (arrangement: Arrangement) => Promise<void>,
		onFailed: (error: unknown) => void,
	) {
		this.#save = save;
		this.#onFailed = onFailed;
	}

	request(arrangement: Arrangement): void {
		if (this.#isSaving) {
			this.#waiting = { arrangement };
			return;
		}
		const serialized = JSON.stringify(arrangement);
		if (serialized === this.#lastSaved) return;
		this.#isSaving = true;
		this.#save(arrangement).then(
			() => this.#settle(serialized),
			(error: unknown) => {
				this.#onFailed(error);
				this.#settle(null);
			},
		);
	}

	#settle(saved: string | null): void {
		this.#lastSaved = saved;
		this.#isSaving = false;
		const waiting = this.#waiting;
		this.#waiting = null;
		if (waiting !== null) this.request(waiting.arrangement);
	}
}
