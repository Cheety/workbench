import { SHELL_CACHE_PREFIX, type ShellRelease } from "./shell-release.ts";

export type ExtendableEvent = {
	waitUntil(promise: Promise<unknown>): void;
};

export type FetchEvent = ExtendableEvent & {
	readonly request: Request;
	respondWith(response: Promise<Response>): void;
};

export type ServiceWorkerEvents = {
	readonly install: ExtendableEvent;
	readonly activate: ExtendableEvent;
	readonly fetch: FetchEvent;
};

/** The part of a `Cache` the service worker uses. */
export type ReleaseCache = {
	addAll(requests: readonly string[]): Promise<void>;
	match(request: Request | string): Promise<Response | undefined>;
	put(request: Request, response: Response): Promise<void>;
};

/** The part of the global scope of a service worker that `serveShell` uses. */
export type ServiceWorkerScope = {
	readonly location: { readonly origin: string };
	readonly caches: {
		open(name: string): Promise<ReleaseCache>;
		keys(): Promise<readonly string[]>;
		delete(name: string): Promise<boolean>;
	};
	readonly clients: { claim(): Promise<void> };
	skipWaiting(): Promise<void>;
	addEventListener<Type extends keyof ServiceWorkerEvents>(
		type: Type,
		listener: (event: ServiceWorkerEvents[Type]) => void,
	): void;
	fetch(request: Request): Promise<Response>;
};

export function serveShell(
	scope: ServiceWorkerScope,
	release: ShellRelease,
): void {
	const pages: ReadonlySet<string> = new Set(release.pages);
	const files: ReadonlySet<string> = new Set(release.files);
	const pluginFiles: ReadonlySet<string> = new Set(release.pluginFiles);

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
		else if (pluginFiles.has(url.pathname))
			event.respondWith(pluginFile(scope, release.cache, request));
	});
}

async function dropOtherReleases(
	caches: ServiceWorkerScope["caches"],
	current: string,
): Promise<void> {
	const names = await caches.keys();
	await Promise.all(
		names
			.filter((name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== current)
			.map((name) => caches.delete(name)),
	);
}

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

async function pluginFile(
	scope: ServiceWorkerScope,
	cacheName: string,
	request: Request,
): Promise<Response> {
	const cache = await scope.caches.open(cacheName);
	const cached = await cache.match(request);
	if (cached !== undefined) return cached;
	const response = await scope.fetch(request);
	if (response.ok) await cache.put(request, response.clone());
	return response;
}
