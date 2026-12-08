import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SHELL_MESSAGES } from "./messages.ts";
import type { InstalledPlugin } from "./plugin-administration-api.ts";
import { InstalledPluginsTable } from "./plugin-administration-page.tsx";

const GALLERY: InstalledPlugin = {
	plugin: "acme/gallery",
	publisher: "acme",
	name: "gallery",
	version: "1.0.0",
	isMarkedActive: true,
	isLoaded: false,
	isRestartPending: false,
	loadFailure: { reason: "missing_dependency" },
};

function textOf(plugins: readonly InstalledPlugin[]): string {
	return renderToStaticMarkup(
		<InstalledPluginsTable
			plugins={plugins}
			messages={SHELL_MESSAGES.en}
			onChange={() => undefined}
		/>,
	)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the table of installed plugins", () => {
	test("shows a plugin marked active that could not be loaded as such, not as active after the restart", () => {
		const text = textOf([GALLERY]);

		expect(text).toBe(
			"Installed plugins Publisher Name Version State Action acme gallery 1.0.0 Could not be loaded Deactivate",
		);
	});
});
