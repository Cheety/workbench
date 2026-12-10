import type {
	ReleaseCache,
	ServiceWorkerEvents,
	ServiceWorkerScope,
} from "../service-worker.ts";

export const FAKE_ORIGIN = "https://workbench.example";

export type FakeServiceWorkerScope = {
	readonly scope: ServiceWorkerScope;
	readonly requested: readonly string[];
	install(): Promise<void>;
	activate(): Promise<void>;
	fetch(path: string, mode: FetchMode): Promise<Response | undefined>;
	cachedPaths(): Readonly<Record<string, readonly string[]>>;
};

export type FetchMode = "navigate" | "cors";

type Listeners = {
	readonly [Type in keyof ServiceWorkerEvents]: ((
		event: ServiceWorkerEvents[Type],
	) => void)[];
};

export function fakeServiceWorkerScope(
	network: (path: string) => Response,
): FakeServiceWorkerScope {
	const caches = new Map<string, Map<string, Response>>();
	const requested: string[] = [];
	const listeners: Listeners = { install: [], activate: [], fetch: [] };

	const fetchFromNetwork = async (request: Request | string) => {
		const path = pathOf(request);
		requested.push(path);
		return network(path);
	};
	const cacheNamed = (name: string): ReleaseCache => {
		const entries = caches.get(name) ?? new Map<string, Response>();
		caches.set(name, entries);
		return {
			addAll: async (requests) => {
				const fetched = await Promise.all(
					requests.map(
						async (request) =>
							[urlOf(request), await fetchFromNetwork(request)] as const,
					),
				);
				if (fetched.some(([, response]) => !response.ok))
					throw new TypeError("a request of addAll failed");
				for (const [url, response] of fetched) entries.set(url, response);
			},
			match: async (request) => entries.get(urlOf(request))?.clone(),
			put: async (request, response) => {
				entries.set(urlOf(request), response);
			},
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
					[...entries.keys()].map(pathOf).sort(),
				]),
			),
	};
}

function urlOf(request: Request | string): string {
	return new URL(
		typeof request === "string" ? request : request.url,
		FAKE_ORIGIN,
	).href;
}

function pathOf(request: Request | string): string {
	const { pathname, search } = new URL(urlOf(request));
	return pathname + search;
}
