import { SHELL_CACHE_PREFIX, type ShellRelease } from "./shell-release.ts";

/**
 * The parts of the service worker scope this file uses. The `DOM` library
 * that types the client code has no service worker types, and adding the
 * `WebWorker` library would change the globals of every other client file.
 */
type ExtendableEvent = Event & {
	waitUntil(promise: Promise<unknown>): void;
};

type FetchEvent = ExtendableEvent & {
	readonly request: Request;
	respondWith(response: Promise<Response>): void;
};

export type ServiceWorkerScope = {
	readonly location: { readonly origin: string };
	readonly caches: CacheStorage;
	readonly clients: { claim(): Promise<void> };
	skipWaiting(): Promise<void>;
	addEventListener(
		type: "install" | "activate",
		listener: (event: ExtendableEvent) => void,
	): void;
	addEventListener(type: "fetch", listener: (event: FetchEvent) => void): void;
	fetch(request: Request): Promise<Response>;
};

const SHELL_PATH = "/";

/**
 * Makes `scope` the service worker of the shell: it keeps the files of one release in a
 * cache of their own, so that the shell loads without network, and leaves
 * every other request, above all those to the API, to the network uncached.
 */
export function serveShell(
	scope: ServiceWorkerScope,
	release: ShellRelease,
): void {
	const cachedPaths: ReadonlySet<string> = new Set(release.paths);

	scope.addEventListener("install", (event) => {
		event.waitUntil(
			scope.caches
				.open(release.cache)
				.then((cache) => cache.addAll([...release.paths]))
				.then(() => scope.skipWaiting()),
		);
	});

	scope.addEventListener("activate", (event) => {
		event.waitUntil(
			dropOtherReleases(scope.caches, release.cache).then(() =>
				scope.clients.claim(),
			),
		);
	});

	scope.addEventListener("fetch", (event) => {
		const { request } = event;
		if (request.method !== "GET") return;
		const url = new URL(request.url);
		if (url.origin !== scope.location.origin) return;
		if (request.mode === "navigate" && url.pathname === SHELL_PATH)
			event.respondWith(shellPage(scope, release.cache, request));
		else if (cachedPaths.has(url.pathname))
			event.respondWith(releaseFile(scope, release.cache, request));
	});
}

async function dropOtherReleases(
	caches: CacheStorage,
	current: string,
): Promise<void> {
	const names = await caches.keys();
	await Promise.all(
		names
			.filter((name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== current)
			.map((name) => caches.delete(name)),
	);
}

/** Asks the network first, so that an open session sees a new release at once. */
async function shellPage(
	scope: ServiceWorkerScope,
	cacheName: string,
	request: Request,
): Promise<Response> {
	try {
		return await scope.fetch(request);
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		const cached = await (await scope.caches.open(cacheName)).match(SHELL_PATH);
		if (cached === undefined) throw error;
		return cached;
	}
}

async function releaseFile(
	scope: ServiceWorkerScope,
	cacheName: string,
	request: Request,
): Promise<Response> {
	const cached = await (await scope.caches.open(cacheName)).match(request);
	return cached ?? scope.fetch(request);
}
