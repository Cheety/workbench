import { describe, expect, test } from "bun:test";
import type { Locale } from "@workbench/sdk/client";
import { SHELL_MESSAGES } from "./messages.ts";
import type {
	ActivatedPlugin,
	UpdatesCheck,
} from "./plugin-administration-api.ts";
import {
	noticeText,
	updatesCheckedText,
} from "./plugin-administration-page.tsx";

const CHECKED_SOURCE: UpdatesCheck["sources"][number] = {
	publisher: "acme",
	url: "https://plugins.acme.example/catalog.json",
	failure: null,
};

const FAILED_SOURCE: UpdatesCheck["sources"][number] = {
	publisher: "globex",
	url: "https://plugins.globex.example/catalog.json",
	failure: { code: "core.source_unreachable", detail: "connection refused" },
};

function updates(count: number): UpdatesCheck["updates"] {
	return Array.from({ length: count }, (_, index) => ({
		plugin: `acme/plugin-${index}`,
		installedVersion: "1.0.0",
		version: "2.0.0",
		digest: `digest-${index}`,
	}));
}

describe("the notice after checking sources for updates", () => {
	test.each<[Locale, number, string]>([
		["en", 0, "Sources checked; 0 updates available."],
		["en", 1, "Sources checked; 1 update available."],
		["en", 2, "Sources checked; 2 updates available."],
		["de", 0, "Quellen geprüft; 0 Updates verfügbar."],
		["de", 1, "Quellen geprüft; 1 Update verfügbar."],
		["de", 2, "Quellen geprüft; 2 Updates verfügbar."],
	])(
		"in %s counts %i updates in singular or plural",
		(locale, count, expected) => {
			const check: UpdatesCheck = {
				sources: [CHECKED_SOURCE],
				updates: updates(count),
			};

			expect(updatesCheckedText(check, SHELL_MESSAGES[locale], locale)).toBe(
				expected,
			);
		},
	);

	test.each<[Locale, number, string]>([
		["en", 0, "Sources checked; 0 updates available. Not checked: globex."],
		["en", 1, "Sources checked; 1 update available. Not checked: globex."],
		["en", 2, "Sources checked; 2 updates available. Not checked: globex."],
		["de", 0, "Quellen geprüft; 0 Updates verfügbar. Nicht geprüft: globex."],
		["de", 1, "Quellen geprüft; 1 Update verfügbar. Nicht geprüft: globex."],
		["de", 2, "Quellen geprüft; 2 Updates verfügbar. Nicht geprüft: globex."],
	])(
		"in %s counts %i updates in singular or plural beside the unchecked sources",
		(locale, count, expected) => {
			const check: UpdatesCheck = {
				sources: [CHECKED_SOURCE, FAILED_SOURCE],
				updates: updates(count),
			};

			expect(updatesCheckedText(check, SHELL_MESSAGES[locale], locale)).toBe(
				expected,
			);
		},
	);
});

const ACTIVATED: ActivatedPlugin = {
	plugin: "acme/notes",
	version: "1.0.0",
	digest: "digest",
	source: null,
	isMarkedActive: true,
	isRestartPending: true,
	optionalDependencies: [],
};

describe("the notice after activating a plugin", () => {
	test.each<[Locale, boolean, string]>([
		[
			"en",
			true,
			"acme/notes is marked active and will be loaded after the restart.",
		],
		[
			"de",
			true,
			"acme/notes ist als aktiv markiert und wird nach dem Neustart geladen.",
		],
		[
			"en",
			false,
			"acme/notes is marked active again; no restart is pending for it.",
		],
		[
			"de",
			false,
			"acme/notes ist wieder als aktiv markiert; dafür steht kein Neustart aus.",
		],
	])(
		"in %s promises the restart only while one is pending (%p)",
		(locale, isRestartPending, expected) => {
			expect(
				noticeText(
					{
						kind: "activated",
						activated: { ...ACTIVATED, isRestartPending },
					},
					SHELL_MESSAGES[locale],
					locale,
				),
			).toBe(expected);
		},
	);
});
