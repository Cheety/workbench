import { describe, expect, test } from "bun:test";
import type { ShellCommand } from "./client-plugins.ts";
import {
	matchingCommands,
	offeredCommands,
	PALETTE_SHORTCUT,
	resolveShortcuts,
} from "./commands.ts";

function operationCommand(
	id: string,
	operation: string,
	defaultShortcut: string | null = null,
): ShellCommand {
	return {
		id,
		title: id,
		defaultShortcut,
		action: { kind: "operation", operation, input: () => ({}) },
	};
}

function clientCommand(
	id: string,
	title = id,
	defaultShortcut: string | null = null,
): ShellCommand {
	return {
		id,
		title,
		defaultShortcut,
		action: { kind: "client", run: () => {} },
	};
}

describe("the commands the shell offers", () => {
	test("leave out a command whose operation the user may not call on the workspace", () => {
		const commands = [
			operationCommand("notes.addNote", "notes.createNote"),
			operationCommand("notes.archiveAll", "notes.archiveNotes"),
			clientCommand("notes.showList"),
		];

		const offered = offeredCommands(commands, new Set(["notes.createNote"]));

		expect(offered.map(({ id }) => id)).toEqual([
			"notes.addNote",
			"notes.showList",
		]);
	});

	test("are only the client actions while the operations the user may call are unknown", () => {
		const commands = [
			operationCommand("notes.addNote", "notes.createNote"),
			clientCommand("notes.showList"),
		];

		const offered = offeredCommands(commands, new Set());

		expect(offered.map(({ id }) => id)).toEqual(["notes.showList"]);
	});
});

describe("the shortcuts of the commands", () => {
	test("are the defaults while the user chose none", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", "Alt+Shift+L")],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt("Alt+Shift+L"),
		]).toEqual(["Alt+Shift+L", "notes.showList"]);
	});

	test("are the user's own over the default, which then triggers nothing", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", "Alt+Shift+L")],
			new Map([["notes.showList", "Ctrl+Alt+J"]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt("Ctrl+Alt+J"),
			shortcuts.commandAt("Alt+Shift+L"),
		]).toEqual(["Ctrl+Alt+J", "notes.showList", undefined]);
	});

	test("are none for a command whose shortcut the user removed", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", "Alt+Shift+L")],
			new Map([["notes.showList", null]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt("Alt+Shift+L"),
		]).toEqual([null, undefined]);
	});

	test("give a default the user chose for another command to that command only", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand("notes.showList", "Show", "Alt+Shift+L"),
				clientCommand("notes.addNote", "Add"),
			],
			new Map([["notes.addNote", "Alt+Shift+L"]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt("Alt+Shift+L"),
		]).toEqual([null, "notes.addNote"]);
	});

	test("give a default two commands declare to the first of them", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand("notes.showList", "Show", "Alt+Shift+L"),
				clientCommand("tasks.showList", "Tasks", "Alt+Shift+L"),
			],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf("tasks.showList"),
			shortcuts.commandAt("Alt+Shift+L"),
		]).toEqual([null, "notes.showList"]);
	});

	test("never give a command the shortcut that opens the palette", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", PALETTE_SHORTCUT)],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt(PALETTE_SHORTCUT),
		]).toEqual([null, undefined]);
	});
});

describe("the commands matching what the user types into the palette", () => {
	const commands = [
		clientCommand("notes.showList", "Show notes"),
		clientCommand("core.resetLayout", "Reset layout"),
		clientCommand("notes.addNote", "Add a note"),
	];

	test("are all of them by title for nothing typed", () => {
		expect(matchingCommands(commands, "").map(({ title }) => title)).toEqual([
			"Add a note",
			"Reset layout",
			"Show notes",
		]);
	});

	test("are those whose title holds each typed word, in any case", () => {
		expect(
			matchingCommands(commands, "  NOTE sh ").map(({ title }) => title),
		).toEqual(["Show notes"]);
	});

	test("are none when no title holds the typed text", () => {
		expect(matchingCommands(commands, "publish")).toEqual([]);
	});
});
