import { describe, expect, test } from "bun:test";
import { type Shortcut, shortcut } from "@workbench/sdk";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { type CommandName, commandName } from "../command-name.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { resolveShortcuts } from "./commands.ts";
import type { ShortcutChange } from "./commands-api.ts";
import {
	IDLE_SHORTCUTS_DIALOG,
	ShortcutsDialog,
	type ShortcutsDialogEvent,
	type ShortcutsDialogState,
	shortcutsDialogAfter,
} from "./shortcuts-dialog.tsx";

const CREATE_NOTE = commandName("workbench/reference.createNote");

const SHOW_SUMMARY = commandName("workbench/reference.showSummary");

const CTRL_ALT_J = shortcut("Ctrl+Alt+J");

const TITLES: ReadonlyMap<CommandName, string> = new Map([
	[CREATE_NOTE, "Create a note"],
	[SHOW_SUMMARY, "Show the reference summary"],
]);

function clientCommand(id: CommandName): ShellCommand {
	return {
		id,
		title: TITLES.get(id) ?? id,
		defaultShortcut: null,
		action: { kind: "client", run: async () => {} },
	};
}

function textOf(
	offered: readonly ShellCommand[],
	personal: ReadonlyMap<CommandName, Shortcut | null>,
): string {
	return renderToStaticMarkup(
		<LocaleProvider locale="en">
			<ShortcutsDialog
				dialog={{ current: null }}
				commands={offered}
				titleOf={(id) => TITLES.get(id) ?? id}
				shortcuts={resolveShortcuts(offered, personal)}
				personal={{ kind: "loaded", shortcuts: personal }}
				onChange={async () => "changed"}
			/>
		</LocaleProvider>,
	)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ");
}

describe("the dialog of the keyboard shortcuts", () => {
	test("lets the user give back a shortcut of their own held by a command not offered here", () => {
		const text = textOf(
			[clientCommand(SHOW_SUMMARY)],
			new Map([[CREATE_NOTE, CTRL_ALT_J]]),
		);

		expect(text).toContain("Create a note: Ctrl+Alt+J");
		expect(text).toContain("Use the default shortcut of Create a note");
	});

	test("lists a command offered here only once, among the offered ones", () => {
		const text = textOf(
			[clientCommand(CREATE_NOTE)],
			new Map([[CREATE_NOTE, CTRL_ALT_J]]),
		);

		expect(
			text.split("Use the default shortcut of Create a note"),
		).toHaveLength(2);
		expect(text).not.toContain("Create a note: Ctrl+Alt+J");
	});
});

function ownChange(): ShortcutChange {
	return { kind: "own", command: CREATE_NOTE, shortcut: CTRL_ALT_J };
}

function stateAfter(
	events: readonly ShortcutsDialogEvent[],
): ShortcutsDialogState {
	return events.reduce(shortcutsDialogAfter, IDLE_SHORTCUTS_DIALOG);
}

const RECORDING_STARTED: ShortcutsDialogEvent = {
	kind: "recordingStarted",
	command: SHOW_SUMMARY,
	title: "Show the reference summary",
};

const RECORDING: ShortcutsDialogState = {
	kind: "recording",
	command: SHOW_SUMMARY,
	title: "Show the reference summary",
	problem: null,
};

describe("the state of the dialog of the keyboard shortcuts", () => {
	test("keeps recording and names the problem when the keys pressed are refused", () => {
		const state = stateAfter([
			RECORDING_STARTED,
			{ kind: "keyRefused", problem: { kind: "needs_modifier" } },
		]);

		expect(state).toEqual({
			...RECORDING,
			problem: { kind: "needs_modifier" },
		});
	});

	test("forgets the problem of the keys pressed last when recording starts anew", () => {
		const state = stateAfter([
			RECORDING_STARTED,
			{ kind: "keyRefused", problem: { kind: "needs_modifier" } },
			RECORDING_STARTED,
		]);

		expect(state).toEqual(RECORDING);
	});

	test("is saving, no longer recording, once a change is requested", () => {
		const change = ownChange();

		const state = stateAfter([
			RECORDING_STARTED,
			{ kind: "changeRequested", change },
		]);

		expect(state).toEqual({ kind: "saving", change });
	});

	test.each(["saved", "not_saved"] as const)(
		"shows that the change being saved ended as %s",
		(outcome) => {
			const change = ownChange();

			const state = stateAfter([
				{ kind: "changeRequested", change },
				{ kind: "changeSettled", change, outcome },
			]);

			expect(state).toEqual({ kind: outcome });
		},
	);

	test.each<[string, ShortcutsDialogEvent, ShortcutsDialogState]>([
		["the dialog was closed", { kind: "dialogClosed" }, { kind: "idle" }],
		["recording started anew", RECORDING_STARTED, RECORDING],
	])("ignores the answer to a change once %s", (_case, movedOn, expected) => {
		const change = ownChange();

		const state = stateAfter([
			{ kind: "changeRequested", change },
			movedOn,
			{ kind: "changeSettled", change, outcome: "saved" },
		]);

		expect(state).toEqual(expected);
	});

	test("ignores the answer to an earlier change while a later one is being saved", () => {
		const earlier = ownChange();
		const later = ownChange();

		const state = stateAfter([
			{ kind: "changeRequested", change: earlier },
			{ kind: "changeRequested", change: later },
			{ kind: "changeSettled", change: earlier, outcome: "not_saved" },
		]);

		expect(state).toEqual({ kind: "saving", change: later });
	});

	test.each<[string, readonly ShortcutsDialogEvent[], ShortcutsDialogState]>([
		[
			"a refused key",
			[{ kind: "keyRefused", problem: { kind: "needs_modifier" } }],
			{ kind: "idle" },
		],
		[
			"a cancelled recording",
			[{ kind: "recordingCancelled" }],
			{ kind: "idle" },
		],
	])("ignores %s while nothing is recorded", (_case, events, expected) => {
		expect(stateAfter(events)).toEqual(expected);
	});
});
