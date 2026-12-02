import { SERVICE_WORKER_PATH } from "./shell-release.ts";

/**
 * Registers the service worker that caches the shell. Browsers offer service
 * workers only in a secure context, so over plain HTTP the shell runs without.
 */
export function registerServiceWorker(navigator: Navigator): void {
	if (!("serviceWorker" in navigator)) return;
	navigator.serviceWorker
		.register(SERVICE_WORKER_PATH)
		.catch((error: unknown) => reportError(error));
}
