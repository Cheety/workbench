import { SHELL_CACHE_PREFIX, type ShellRelease } from "./shell-release.ts";

/** The parts of the service worker scope this file uses (ADR-0040). */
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

/**
 * Makes `scope` the service worker of the shell: it keeps the pages and files
 * of one release in a cache of their own, so that the shell loads without
 * network, and leaves every other request, above all those to the API, to
 * the network uncached.
 */
export function serveShell(
	scope: ServiceWorkerScope,
	release: ShellRelease,
): void {
	const pages: ReadonlySet<string> = new Set(release.pages);
	const files: ReadonlySet<string> = new Set(release.files);

	scope.addEventListener("install", (event) => {
		event.waitUntil(
			scope.caches
				.open(release.cache)
				.then((cache) => cache.addAll([...release.pages, ...release.files]))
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
		if (request.mode === "navigate" && pages.has(url.pathname))
			event.respondWith(page(scope, release.cache, request, url.pathname));
		else if (files.has(url.pathname))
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
async function page(
	scope: ServiceWorkerScope,
	cacheName: string,
	request: Request,
	path: string,
): Promise<Response> {
	try {
		return await scope.fetch(request);
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		const cached = await (await scope.caches.open(cacheName)).match(path);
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
