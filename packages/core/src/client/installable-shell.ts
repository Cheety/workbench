import { SERVICE_WORKER_PATH } from "./shell-release.ts";

export function registerServiceWorker(navigator: Navigator): void {
	if (!("serviceWorker" in navigator)) return;
	navigator.serviceWorker
		.register(SERVICE_WORKER_PATH)
		.catch((error: unknown) => reportError(error));
}
