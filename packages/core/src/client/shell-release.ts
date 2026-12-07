export const SHELL_PATH = "/";

export const SERVICE_WORKER_PATH = "/service-worker.js";

export const WEB_APP_MANIFEST_PATH = "/manifest.webmanifest";

export const SHELL_CACHE_PREFIX = "workbench-shell-";

export const PLUGIN_FILES_PATH_PREFIX = "/plugins/";

export type ShellRelease = {
	readonly cache: string;
	readonly pages: readonly string[];
	readonly files: readonly string[];
};
