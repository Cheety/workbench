import { describe, expect, test } from "bun:test";
import type { Locale } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { DevPanelPlugin } from "./dev-panel.ts";
import { type DevPanelState, DevPanelView } from "./dev-panel-dialog.tsx";

const DOCUMENTS: DevPanelPlugin = {
	plugin: "acme/documents",
	views: [{ name: "acme/documents.list", title: "Documents" }],
	commands: [
		{ name: "acme/documents.createDocument", title: "Create a document" },
	],
	operations: [{ name: "acme/documents.listDocuments", kind: "query" }],
	extensionPoints: [
		{
			name: "acme/documents.templates",
			contributions: [{ plugin: "acme/gallery" }, { plugin: "acme/minutes" }],
		},
	],
	events: [{ name: "acme/documents.DocumentCreated", version: 2 }],
	subscriptions: [],
	overrides: [],
};

const GALLERY: DevPanelPlugin = {
	plugin: "acme/gallery",
	views: [],
	commands: [],
	operations: [],
	extensionPoints: [{ name: "acme/gallery.filters", contributions: [] }],
	events: [],
	subscriptions: [{ event: "acme/documents.DocumentCreated" }],
	overrides: [
		{
			kind: "command",
			target: "acme/documents.createDocument",
			replacement: "createTile",
			isApproved: false,
		},
		{
			kind: "view",
			target: "acme/documents.list",
			replacement: "tiles",
			isApproved: true,
		},
	],
};

function textOf(state: DevPanelState, locale: Locale = "en"): string {
	return renderToStaticMarkup(
		<LocaleProvider locale={locale}>
			<DevPanelView state={state} />
		</LocaleProvider>,
	)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the dev panel in the shell", () => {
	test("shows the registrations of each plugin under its plugin ID", () => {
		const text = textOf({ kind: "shown", plugins: [DOCUMENTS, GALLERY] });

		expect(text).toBe(
			[
				"acme/documents",
				"Views acme/documents.list: Documents",
				"Commands acme/documents.createDocument: Create a document",
				"Operations acme/documents.listDocuments (query)",
				"Extension points acme/documents.templates Contributions from acme/gallery, acme/minutes",
				"Events acme/documents.DocumentCreated, version 2",
				"Subscribed events None",
				"Overrides None",
				"acme/gallery",
				"Views None",
				"Commands None",
				"Operations None",
				"Extension points acme/gallery.filters No contributions",
				"Events None",
				"Subscribed events acme/documents.DocumentCreated",
				"Overrides command acme/documents.createDocument → createTile, not approved view acme/documents.list → tiles, approved",
			].join(" "),
		);
	});

	test.each([
		[{ kind: "loading" } as const, "en", "Loading the registrations…"],
		[
			{ kind: "failed" } as const,
			"de",
			"Die Registrierungen konnten nicht geladen werden.",
		],
		[{ kind: "shown", plugins: [] } as const, "de", "Kein Plugin ist aktiv."],
	] as const)("says so while the panel is %o in %s", (state, locale, text) => {
		expect(textOf(state, locale)).toBe(text);
	});
});
