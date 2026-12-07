import { describe, expect, test } from "bun:test";
import { type Shortcut, shortcut } from "@workbench/sdk";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { type CommandName, commandName } from "../command-name.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { resolveShortcuts } from "./commands.ts";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";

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
