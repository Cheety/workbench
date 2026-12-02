/** The page of the shell; it is also where the installed web app starts. */
export const SHELL_PATH = "/";

/** Served from the root, since a service worker controls only the paths below its own. */
export const SERVICE_WORKER_PATH = "/service-worker.js";

export const WEB_APP_MANIFEST_PATH = "/manifest.webmanifest";

export const SHELL_CACHE_PREFIX = "workbench-shell-";

/**
 * The files of one release of the shell, which its service worker caches:
 * `pages` it asks the network for first, `files` it serves from the cache.
 * `cache` names the cache and changes with their content.
 */
export type ShellRelease = {
	readonly cache: string;
	readonly pages: readonly string[];
	readonly files: readonly string[];
};
