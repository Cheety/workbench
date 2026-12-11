import { negotiateLocale } from "@workbench/sdk/client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { setSystemTimer } from "../hook-timeout.ts";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	type LoadChunk,
	requestChunkStatusFromInstance,
} from "./plugin-chunks.ts";
import { browserChannels, type OpenChannels } from "./realtime-channels.ts";
import { Shell } from "./shell.tsx";
import { SERVICE_WORKER_PATH } from "./shell-release.ts";

const ROOT_ELEMENT_ID = "root";

const loadChunk: LoadChunk = (chunk) => import(chunk);

const openChannels: OpenChannels = () =>
	browserChannels({ setTimer: setSystemTimer, random: Math.random });

export class MissingRootElementError extends Error {
	constructor() {
		super(`the page of the shell has no element #${ROOT_ELEMENT_ID}`);
		this.name = "MissingRootElementError";
	}
}

function registerServiceWorker(navigator: Navigator): void {
	if (!("serviceWorker" in navigator)) return;
	navigator.serviceWorker
		.register(SERVICE_WORKER_PATH)
		.catch((error: unknown) => reportError(error));
}

export function startShell(): void {
	const root = document.getElementById(ROOT_ELEMENT_ID);
	if (root === null) throw new MissingRootElementError();
	const locale = negotiateLocale(navigator.languages);
	document.documentElement.lang = locale;
	document.title = SHELL_MESSAGES[locale].documentTitle;
	registerServiceWorker(navigator);
	createRoot(root).render(
		<StrictMode>
			<Shell
				loadChunk={loadChunk}
				requestChunkStatus={requestChunkStatusFromInstance}
				openChannels={openChannels}
				locale={locale}
			/>
		</StrictMode>,
	);
}
