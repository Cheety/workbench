export const SHELL_PATH = "/";

export const SERVICE_WORKER_PATH = "/service-worker.js";

export const WEB_APP_MANIFEST_PATH = "/manifest.webmanifest";

export const SHELL_CACHE_PREFIX = "workbench-shell-";

/**
 * The paths of one release of the client, as its service worker caches them
 * in `cache`: the pages and the files of the shell on install, a plugin file
 * on its first use.
 */
export type ShellRelease = {
	readonly cache: string;
	readonly pages: readonly string[];
	readonly files: readonly string[];
	readonly pluginFiles: readonly string[];
};
