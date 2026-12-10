import { useSyncExternalStore } from "react";
import { reportDefect } from "./session.ts";

export type LoadableState<Value> =
	| { readonly kind: "loading" }
	| { readonly kind: "loaded"; readonly value: Value }
	| { readonly kind: "failed" };

const LOADING = { kind: "loading" } as const;

const FAILED = { kind: "failed" } as const;

/**
 * A value the client loads from the instance, kept for everyone who shows it.
 *
 * It asks the instance when its first watcher arrives, once however many
 * watch it; a watcher that arrives during a load waits for that load. The
 * state changes only when an answer arrives, so a value stays shown while it
 * loads anew, and the answer of a load that a later one superseded is
 * dropped. A watcher that arrives after everyone left sees the value kept and
 * makes it load anew. A failed load is `failed`, after `reportError` got any
 * failure but a refused or unanswered request.
 */
export class Loadable<Value> {
	readonly #load: () => Promise<Value>;
	readonly #reportError: (error: unknown) => void;
	readonly #watchers = new Set<{ readonly onChange: () => void }>();
	#state: LoadableState<Value> = LOADING;
	#latestLoad = 0;
	#isLoading = false;

	constructor(
		load: () => Promise<Value>,
		reportError: (error: unknown) => void,
	) {
		this.#load = load;
		this.#reportError = reportError;
	}

	/** Calls `onChange` after each change of the state, until the returned function is called. */
	readonly watch = (onChange: () => void): (() => void) => {
		const watcher = { onChange };
		this.#watchers.add(watcher);
		if (this.#watchers.size === 1 && !this.#isLoading) void this.#loadAnew();
		return () => {
			this.#watchers.delete(watcher);
		};
	};

	/** The same object until the state changes. */
	readonly state = (): LoadableState<Value> => this.#state;

	/**
	 * Says that the instance now holds another value, as after a change the
	 * client sent. While someone watches, loads anew and resolves once that
	 * load is answered; else forgets the value, so the next watcher loads it.
	 * Never rejects.
	 */
	invalidate(): Promise<void> {
		if (this.#watchers.size > 0) return this.#loadAnew();
		this.#latestLoad += 1;
		this.#isLoading = false;
		this.#state = LOADING;
		return Promise.resolve();
	}

	async #loadAnew(): Promise<void> {
		this.#latestLoad += 1;
		const load = this.#latestLoad;
		this.#isLoading = true;
		const answered = await this.#answer();
		if (load !== this.#latestLoad) return;
		this.#isLoading = false;
		this.#state = answered;
		for (const { onChange } of [...this.#watchers]) onChange();
	}

	async #answer(): Promise<LoadableState<Value>> {
		try {
			return { kind: "loaded", value: await this.#load() };
		} catch (error) {
			reportDefect(error, this.#reportError);
			return FAILED;
		}
	}
}

/**
 * One loadable per key, such as per workspace, each made on first use and
 * kept, so that everyone who asks for a key shares its load and its value.
 */
export function loadablesByKey<Key extends string, Value>(
	load: (key: Key) => Promise<Value>,
	reportError: (error: unknown) => void,
): (key: Key) => Loadable<Value> {
	const loadables = new Map<Key, Loadable<Value>>();
	return (key) => {
		const known = loadables.get(key);
		if (known !== undefined) return known;
		const loadable = new Loadable(() => load(key), reportError);
		loadables.set(key, loadable);
		return loadable;
	};
}

function watchNothing(): () => void {
	return () => {};
}

function noState(): null {
	return null;
}

/**
 * The state of the loadable, which the component watches while mounted; null
 * without a loadable, when there is nothing to ask.
 */
export function useLoadable<Value>(
	loadable: Loadable<Value>,
): LoadableState<Value>;
export function useLoadable<Value>(
	loadable: Loadable<Value> | null,
): LoadableState<Value> | null;
export function useLoadable<Value>(
	loadable: Loadable<Value> | null,
): LoadableState<Value> | null {
	return useSyncExternalStore(
		loadable?.watch ?? watchNothing,
		loadable?.state ?? noState,
		loadable?.state ?? noState,
	);
}
