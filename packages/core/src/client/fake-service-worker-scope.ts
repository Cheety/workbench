import type {
	ReleaseCache,
	ServiceWorkerEvents,
	ServiceWorkerScope,
} from "./service-worker.ts";

export const FAKE_ORIGIN = "https://workbench.example";

/**
 * A service worker scope in memory: caches keyed by path, a network that
 * answers each path with `network` and records it, and the events the
 * browser would dispatch, each resolving once its `waitUntil` promises have.
 */
export type FakeServiceWorkerScope = {
	readonly scope: ServiceWorkerScope;
	/** The paths the network was asked for, in order. */
	readonly requested: readonly string[];
	install(): Promise<void>;
	activate(): Promise<void>;
	/** The answer of the service worker, `undefined` if it lets the request pass. */
	fetch(path: string, mode: FetchMode): Promise<Response | undefined>;
	/** The paths in each cache, by cache name. */
	cachedPaths(): Readonly<Record<string, readonly string[]>>;
};

/** How the browser asks: `navigate` for a page, `cors` for a script or file. */
export type FetchMode = "navigate" | "cors";

type CachedResponse = { readonly body: ArrayBuffer; readonly status: number };

type Listeners = {
	readonly [Type in keyof ServiceWorkerEvents]: ((
		event: ServiceWorkerEvents[Type],
	) => void)[];
};

export function fakeServiceWorkerScope(
	network: (path: string) => Response,
): FakeServiceWorkerScope {
	const caches = new Map<string, Map<string, CachedResponse>>();
	const requested: string[] = [];
	const listeners: Listeners = { install: [], activate: [], fetch: [] };

	const fetchFromNetwork = async (request: Request | string) => {
		const path = pathOf(request);
		requested.push(path);
		return network(path);
	};
	const cacheNamed = (name: string): ReleaseCache => {
		const entries = caches.get(name) ?? new Map<string, CachedResponse>();
		caches.set(name, entries);
		const store = async (path: string, response: Response) => {
			entries.set(path, {
				body: await response.arrayBuffer(),
				status: response.status,
			});
		};
		return {
			addAll: async (requests) => {
				for (const request of requests)
					await store(pathOf(request), await fetchFromNetwork(request));
			},
			match: async (request) => {
				const cached = entries.get(pathOf(request));
				return cached === undefined
					? undefined
					: new Response(cached.body, { status: cached.status });
			},
			put: (request, response) => store(pathOf(request), response),
		};
	};
	const extendable = () => {
		const pending: Promise<unknown>[] = [];
		return {
			pending,
			waitUntil: (promise: Promise<unknown>) => {
				pending.push(promise);
			},
		};
	};
	const lifecycle = async (type: "install" | "activate") => {
		const event = extendable();
		for (const listener of listeners[type]) listener(event);
		await Promise.all(event.pending);
	};

	const scope: ServiceWorkerScope = {
		location: { origin: FAKE_ORIGIN },
		caches: {
			open: async (name) => cacheNamed(name),
			keys: async () => [...caches.keys()],
			delete: async (name) => caches.delete(name),
		},
		clients: { claim: async () => {} },
		skipWaiting: async () => {},
		addEventListener: (type, listener) => {
			listeners[type].push(listener);
		},
		fetch: fetchFromNetwork,
	};

	return {
		scope,
		requested,
		install: () => lifecycle("install"),
		activate: () => lifecycle("activate"),
		fetch: async (path, mode) => {
			const event = extendable();
			let answer: Promise<Response> | undefined;
			const request = new Request(new URL(path, FAKE_ORIGIN).href, { mode });
			for (const listener of listeners.fetch)
				listener({
					...event,
					request,
					respondWith: (response) => {
						answer = response;
					},
				});
			await Promise.all(event.pending);
			return answer;
		},
		cachedPaths: () =>
			Object.fromEntries(
				[...caches].map(([name, entries]) => [
					name,
					[...entries.keys()].sort(),
				]),
			),
	};
}

function pathOf(request: Request | string): string {
	return new URL(
		typeof request === "string" ? request : request.url,
		FAKE_ORIGIN,
	).pathname;
}
