import { negotiateLocale } from "@workbench/sdk/client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ClientPluginLoaders } from "./client-plugins.ts";
import { registerServiceWorker } from "./installable-shell.ts";
import { SHELL_MESSAGES } from "./messages.ts";
import { Shell } from "./shell.tsx";

const ROOT_ELEMENT_ID = "root";

export class MissingRootElementError extends Error {
	constructor() {
		super(`the page of the shell has no element #${ROOT_ELEMENT_ID}`);
		this.name = "MissingRootElementError";
	}
}

export function startShell(loaders: ClientPluginLoaders): void {
	const root = document.getElementById(ROOT_ELEMENT_ID);
	if (root === null) throw new MissingRootElementError();
	const locale = negotiateLocale(navigator.languages);
	document.documentElement.lang = locale;
	document.title = SHELL_MESSAGES[locale].documentTitle;
	registerServiceWorker(navigator);
	createRoot(root).render(
		<StrictMode>
			<Shell loaders={loaders} locale={locale} />
		</StrictMode>,
	);
}
