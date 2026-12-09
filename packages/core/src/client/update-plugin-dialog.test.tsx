import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SHELL_MESSAGES } from "./messages.ts";
import type { OfferedUpdate } from "./plugin-administration-api.ts";
import { UpdatePluginDialog } from "./update-plugin-dialog.tsx";

const GALLERY_UPDATE: OfferedUpdate = {
	plugin: "acme/gallery",
	publisher: "acme",
	name: "gallery",
	version: "1.0.0",
	isMarkedActive: true,
	isLoaded: true,
	isRestartPending: false,
	loadFailure: null,
	hasNoMoreUpdates: false,
	availableUpdate: { version: "2.0.0", digest: "cd34" },
	downgrades: [],
};

function textOf(markup: string): string {
	return markup
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the confirmation of an update", () => {
	test("names the installed version, the new version, its digest, the Snapshot and the full access", () => {
		const markup = renderToStaticMarkup(
			<UpdatePluginDialog
				dialog={createRef()}
				update={GALLERY_UPDATE}
				messages={SHELL_MESSAGES.en}
				onConfirm={() => {}}
			/>,
		);

		expect(textOf(markup)).toBe(
			"Update acme/gallery? Installed version 1.0.0 Version 2.0.0 SHA-256 digest cd34 The next start keeps a Snapshot of the data of the plugin and then migrates it to the new version. This plugin sees all data of the instance. It runs inside the instance without isolation; install it only if you trust its publisher. Cancel Update with full access",
		);
	});
});
