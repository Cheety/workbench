/** Served from the root, since a service worker controls only the paths below its own. */
export const SERVICE_WORKER_PATH = "/service-worker.js";

export const MANIFEST_PATH = "/manifest.webmanifest";

export const SHELL_CACHE_PREFIX = "workbench-shell-";

/**
 * The files of one release of the shell, which its service worker caches;
 * `cache` names the cache and changes with their content.
 */
export type ShellRelease = {
	readonly cache: string;
	readonly paths: readonly string[];
};
