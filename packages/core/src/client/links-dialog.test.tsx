import { describe, expect, test } from "bun:test";
import type { Locale } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { type ObjectLinksState, ObjectLinksView } from "./links-dialog.tsx";

const MINUTES = {
	plugin: "workbench/reference",
	type: "note",
	id: "n1",
	title: "Minutes",
};

const SEND_MINUTES = {
	plugin: "workbench/tasks",
	type: "task",
	id: "t1",
	title: "Send the minutes",
};

function textOf(state: ObjectLinksState, locale: Locale = "de"): string {
	return renderToStaticMarkup(
		<LocaleProvider locale={locale}>
			<ObjectLinksView state={state} onOpen={() => {}} onLoadMore={() => {}} />
		</LocaleProvider>,
	)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

describe("the links of an object in the shell", () => {
	test.each([
		["de", "Objekt nicht verfügbar"] as const,
		["en", "Object not available"] as const,
	])(
		"shows an object that is no longer registered as not available in %s",
		(locale, text) => {
			expect(textOf({ kind: "unavailable" }, locale)).toBe(text);
		},
	);

	test("names the links and backlinks of an object with their link type and the title of the other object", () => {
		const text = textOf({
			kind: "shown",
			object: MINUTES,
			links: { links: [], next: { kind: "end" } },
			backlinks: {
				links: [{ type: "workbench/tasks.derived-from", object: SEND_MINUTES }],
				next: { kind: "end" },
			},
		});

		expect(text).toBe(
			"Minutes Links Keine Backlinks workbench/tasks.derived-from: Send the minutes",
		);
	});
});
