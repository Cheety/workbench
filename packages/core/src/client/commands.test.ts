import { describe, expect, test } from "bun:test";
import { type Shortcut, shortcut } from "@workbench/sdk";
import type { ShellCommand } from "./client-plugins.ts";
import {
	type CommandRunner,
	matchingCommands,
	offeredCommands,
	PALETTE_SHORTCUT,
	resolveShortcuts,
	runCommand,
} from "./commands.ts";
import { UnexpectedResponseError } from "./session.ts";

const ALT_SHIFT_L = shortcut("Alt+Shift+L");

const CTRL_ALT_J = shortcut("Ctrl+Alt+J");

function operationCommand(
	id: string,
	operation: string,
	defaultShortcut: Shortcut | null = null,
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
	defaultShortcut: Shortcut | null = null,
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
			[clientCommand("notes.showList", "Show", ALT_SHIFT_L)],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([ALT_SHIFT_L, "notes.showList"]);
	});

	test("are the user's own over the default, which then triggers nothing", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", ALT_SHIFT_L)],
			new Map([["notes.showList", CTRL_ALT_J]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt(CTRL_ALT_J),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([CTRL_ALT_J, "notes.showList", undefined]);
	});

	test("are none for a command whose shortcut the user removed", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand("notes.showList", "Show", ALT_SHIFT_L)],
			new Map([["notes.showList", null]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([null, undefined]);
	});

	test("give a default the user chose for another command to that command only", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand("notes.showList", "Show", ALT_SHIFT_L),
				clientCommand("notes.addNote", "Add"),
			],
			new Map([["notes.addNote", ALT_SHIFT_L]]),
		);

		expect([
			shortcuts.shortcutOf("notes.showList"),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([null, "notes.addNote"]);
	});

	test("give a default two commands declare to the first of them", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand("notes.showList", "Show", ALT_SHIFT_L),
				clientCommand("tasks.showList", "Tasks", ALT_SHIFT_L),
			],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf("tasks.showList"),
			shortcuts.commandAt(ALT_SHIFT_L),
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

const FORBIDDEN = new UnexpectedResponseError(
	"/api/workspaces/travel/operations/notes.createNote",
	403,
);

const BUG = new Error("a bug in the command");

function recordingRunner(
	callOperation: CommandRunner["callOperation"] = async () => {},
) {
	const reported: unknown[] = [];
	const runner: CommandRunner = {
		shell: { openView: () => {} },
		callOperation,
		reportError: (error) => reported.push(error),
	};
	return { runner, reported };
}

describe("running a command", () => {
	test("calls its operation with its input and is done", async () => {
		const calls: unknown[] = [];
		const { runner } = recordingRunner(async (operation, input) => {
			calls.push([operation, input]);
		});
		const command: ShellCommand = {
			...operationCommand("notes.addNote", "notes.createNote"),
			action: {
				kind: "operation",
				operation: "notes.createNote",
				input: () => ({ title: "Untitled" }),
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, calls]).toEqual([
			"done",
			[["notes.createNote", { title: "Untitled" }]],
		]);
	});

	test.each([
		["the instance refusing the call", FORBIDDEN, []],
		["an answer of the wrong form", BUG, [BUG]],
	])(
		"fails for %s and reports only a defect",
		async (_reason, error, reports) => {
			const { runner, reported } = recordingRunner(() => Promise.reject(error));

			const outcome = await runCommand(
				operationCommand("notes.addNote", "notes.createNote"),
				runner,
			);

			expect([outcome, reported]).toEqual(["failed", reports]);
		},
	);

	test("fails and reports a client action that throws", async () => {
		const { runner, reported } = recordingRunner();
		const command: ShellCommand = {
			...clientCommand("notes.showList"),
			action: {
				kind: "client",
				run: () => {
					throw BUG;
				},
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, reported]).toEqual(["failed", [BUG]]);
	});
});
