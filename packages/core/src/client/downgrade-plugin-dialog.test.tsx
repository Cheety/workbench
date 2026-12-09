import { describe, expect, test } from "bun:test";
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DowngradePluginDialog } from "./downgrade-plugin-dialog.tsx";
import { SHELL_MESSAGES } from "./messages.ts";
import type { OfferedDowngrade } from "./plugin-administration-api.ts";

const TAKEN_AT = "2026-12-02T04:00:00.000Z";

const GALLERY_DOWNGRADE: OfferedDowngrade = {
	plugin: "acme/gallery",
	publisher: "acme",
	name: "gallery",
	version: "2.0.0",
	isMarkedActive: true,
	isLoaded: true,
	isRestartPending: false,
	loadFailure: null,
	hasNoMoreUpdates: false,
	availableUpdate: null,
	downgrades: [{ version: "1.0.0", takenAt: TAKEN_AT }],
	downgrade: { version: "1.0.0", takenAt: TAKEN_AT },
};

function textOf(markup: string): string {
	return markup
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ")
		.trim();
}

function rendered(): string {
	return renderToStaticMarkup(
		<DowngradePluginDialog
			dialog={createRef()}
			downgrade={GALLERY_DOWNGRADE}
			messages={SHELL_MESSAGES.en}
			onConfirm={() => {}}
		/>,
	);
}

describe("the confirmation of a downgrade", () => {
	test("names both versions and warns that the data since the Snapshot is lost before the admin confirms", () => {
		const text = textOf(rendered());

		expect(text).toStartWith(
			"Downgrade acme/gallery to 1.0.0? Installed version 2.0.0 Version 1.0.0 Snapshot taken",
		);
		expect(text).toEndWith(
			"The next start restores the Snapshot. Everything the plugin stored since then is lost: its tables, objects, links, settings and jobs. The data of other plugins stays. Cancel Accept the data loss and downgrade",
		);
	});

	test("gives the time the Snapshot was taken in a machine-readable form", () => {
		expect(rendered()).toContain(`<time dateTime="${TAKEN_AT}">`);
	});
});
