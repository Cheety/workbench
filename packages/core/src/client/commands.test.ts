import { describe, expect, test } from "bun:test";
import { type Shortcut, shortcut } from "@workbench/sdk";
import { type CommandName, commandName } from "../command-name.ts";
import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";
import type { ShellCommand } from "./client-plugins.ts";
import {
	type CommandRunner,
	matchingCommands,
	offeredCommands,
	resolveShortcuts,
	runCommand,
} from "./commands.ts";
import { MissingChunkError } from "./plugin-chunks.ts";
import { UnexpectedResponseError } from "./session.ts";

const ADD_NOTE = commandName("acme/notes.addNote");

const ARCHIVE_ALL = commandName("acme/notes.archiveAll");

const SHOW_LIST = commandName("acme/notes.showList");

const SHOW_TASKS = commandName("acme/tasks.showList");

const RESET_LAYOUT = commandName("core.resetLayout");

const ALT_SHIFT_L = shortcut("Alt+Shift+L");

const CTRL_ALT_J = shortcut("Ctrl+Alt+J");

function operationCommand(
	id: CommandName,
	operation: string,
	defaultShortcut: Shortcut | null = null,
): ShellCommand {
	return {
		id,
		title: id,
		defaultShortcut,
		action: { kind: "operation", operation, input: async () => ({}) },
	};
}

function clientCommand(
	id: CommandName,
	title: string = id,
	defaultShortcut: Shortcut | null = null,
): ShellCommand {
	return {
		id,
		title,
		defaultShortcut,
		action: { kind: "client", run: async () => {} },
	};
}

describe("the commands the shell offers", () => {
	test("leave out a command whose operation the user may not call on the workspace", () => {
		const commands = [
			operationCommand(ADD_NOTE, "acme/notes.createNote"),
			operationCommand(ARCHIVE_ALL, "acme/notes.archiveNotes"),
			clientCommand(SHOW_LIST),
		];

		const offered = offeredCommands(
			commands,
			new Set(["acme/notes.createNote"]),
		);

		expect(offered.map(({ id }) => id)).toEqual([ADD_NOTE, SHOW_LIST]);
	});

	test("are only the client actions while the operations the user may call are unknown", () => {
		const commands = [
			operationCommand(ADD_NOTE, "acme/notes.createNote"),
			clientCommand(SHOW_LIST),
		];

		const offered = offeredCommands(commands, new Set());

		expect(offered.map(({ id }) => id)).toEqual([SHOW_LIST]);
	});
});

describe("the shortcuts of the commands", () => {
	test("are the defaults while the user chose none", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand(SHOW_LIST, "Show", ALT_SHIFT_L)],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf(SHOW_LIST),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([ALT_SHIFT_L, SHOW_LIST]);
	});

	test("are the user's own over the default, which then triggers nothing", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand(SHOW_LIST, "Show", ALT_SHIFT_L)],
			new Map([[SHOW_LIST, CTRL_ALT_J]]),
		);

		expect([
			shortcuts.shortcutOf(SHOW_LIST),
			shortcuts.commandAt(CTRL_ALT_J),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([CTRL_ALT_J, SHOW_LIST, undefined]);
	});

	test("are none for a command whose shortcut the user removed", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand(SHOW_LIST, "Show", ALT_SHIFT_L)],
			new Map([[SHOW_LIST, null]]),
		);

		expect([
			shortcuts.shortcutOf(SHOW_LIST),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([null, undefined]);
	});

	test("give a default the user chose for another command to that command only", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand(SHOW_LIST, "Show", ALT_SHIFT_L),
				clientCommand(ADD_NOTE, "Add"),
			],
			new Map([[ADD_NOTE, ALT_SHIFT_L]]),
		);

		expect([
			shortcuts.shortcutOf(SHOW_LIST),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([null, ADD_NOTE]);
	});

	test("give a default two commands declare to the first of them", () => {
		const shortcuts = resolveShortcuts(
			[
				clientCommand(SHOW_LIST, "Show", ALT_SHIFT_L),
				clientCommand(SHOW_TASKS, "Tasks", ALT_SHIFT_L),
			],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf(SHOW_TASKS),
			shortcuts.commandAt(ALT_SHIFT_L),
		]).toEqual([null, SHOW_LIST]);
	});

	test("never give a command the shortcut that opens the palette", () => {
		const shortcuts = resolveShortcuts(
			[clientCommand(SHOW_LIST, "Show", PALETTE_SHORTCUT)],
			new Map(),
		);

		expect([
			shortcuts.shortcutOf(SHOW_LIST),
			shortcuts.commandAt(PALETTE_SHORTCUT),
		]).toEqual([null, undefined]);
	});
});

describe("the commands matching what the user types into the palette", () => {
	const commands = [
		clientCommand(SHOW_LIST, "Show notes"),
		clientCommand(RESET_LAYOUT, "Reset layout"),
		clientCommand(ADD_NOTE, "Add a note"),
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
	"missing_right",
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
			...operationCommand(ADD_NOTE, "acme/notes.createNote"),
			action: {
				kind: "operation",
				operation: "acme/notes.createNote",
				input: async () => ({ title: "Untitled" }),
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, calls]).toEqual([
			"done",
			[["acme/notes.createNote", { title: "Untitled" }]],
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
				operationCommand(ADD_NOTE, "acme/notes.createNote"),
				runner,
			);

			expect([outcome, reported]).toEqual(["failed", reports]);
		},
	);

	test("fails and reports a client action that throws", async () => {
		const { runner, reported } = recordingRunner();
		const command: ShellCommand = {
			...clientCommand(SHOW_LIST),
			action: {
				kind: "client",
				run: async () => {
					throw BUG;
				},
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, reported]).toEqual(["failed", [BUG]]);
	});

	test("fails and reports an operation command whose code cannot be loaded, without calling the operation", async () => {
		const calls: unknown[] = [];
		const { runner, reported } = recordingRunner(async (operation) => {
			calls.push(operation);
		});
		const command: ShellCommand = {
			...operationCommand(ADD_NOTE, "acme/notes.createNote"),
			action: {
				kind: "operation",
				operation: "acme/notes.createNote",
				input: () => Promise.reject(BUG),
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, reported, calls]).toEqual(["failed", [BUG], []]);
	});

	test("marks an operation command whose chunk is missing without reporting a defect or calling the operation", async () => {
		const calls: unknown[] = [];
		const { runner, reported } = recordingRunner(async (operation) => {
			calls.push(operation);
		});
		const missingChunk = new MissingChunkError(
			"/assets/notes-1a2b.js",
			new TypeError("failed to fetch"),
		);
		const command: ShellCommand = {
			...operationCommand(ADD_NOTE, "acme/notes.createNote"),
			action: {
				kind: "operation",
				operation: "acme/notes.createNote",
				input: () => Promise.reject(missingChunk),
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, reported, calls]).toEqual(["chunk_missing", [], []]);
	});

	test("marks a client command whose chunk is missing without reporting a defect", async () => {
		const { runner, reported } = recordingRunner();
		const missingChunk = new MissingChunkError(
			"/assets/notes-1a2b.js",
			new TypeError("failed to fetch"),
		);
		const command: ShellCommand = {
			...clientCommand(SHOW_LIST),
			action: {
				kind: "client",
				run: () => Promise.reject(missingChunk),
			},
		};

		const outcome = await runCommand(command, runner);

		expect([outcome, reported]).toEqual(["chunk_missing", []]);
	});
});
