import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SHELL_MESSAGES } from "./messages.ts";
import type { UninstallationPreview } from "./plugin-administration-api.ts";
import { UninstallPluginDialog } from "./uninstall-plugin-dialog.tsx";

const GALLERY: UninstallationPreview = {
	plugin: "acme/gallery",
	version: "1.0.0",
	digest: "ab12",
	foreignLinks: 2,
	requiredBy: [],
};

function markupOf(preview: UninstallationPreview): string {
	return renderToStaticMarkup(
		<UninstallPluginDialog
			dialog={createRef()}
			preview={preview}
			messages={SHELL_MESSAGES.en}
			onConfirm={() => {}}
		/>,
	);
}

function textOf(markup: string): string {
	return markup
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the confirmation of an uninstallation", () => {
	test("names the version, the digest and how many links of other plugins deleting its data removes, keeping the data by default", () => {
		const markup = markupOf(GALLERY);

		expect({
			text: textOf(markup),
			checked: markup.match(/<input[^>]* checked=""[^>]*>/g),
		}).toEqual({
			text: "Uninstall acme/gallery? Version 1.0.0 SHA-256 digest ab12 Data of the plugin Keep its data Reinstalling acme/gallery finds its data again. Delete its data The next start deletes its schema, objects, links, settings and jobs, including 2 links of other plugins. Cancel Uninstall",
			checked: [expect.stringContaining('value="keep"')],
		});
	});

	test("names the active plugins requiring it and offers no uninstallation", () => {
		const text = textOf(
			markupOf({ ...GALLERY, requiredBy: ["acme/board", "acme/wall"] }),
		);

		expect(text).toBe(
			"Uninstall acme/gallery? Version 1.0.0 SHA-256 digest ab12 The active plugins acme/board, acme/wall require acme/gallery; deactivate them first. Cancel",
		);
	});
});
