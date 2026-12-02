import { type Shortcut, shortcut } from "@workbench/sdk";
import type { CommandContext } from "@workbench/sdk/client";
import { type CommandName, commandName } from "../command-name.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { reportDefect } from "./session.ts";

/** The command of the shell that shows the default layout again. */
export const RESET_LAYOUT_COMMAND = commandName("core.resetLayout");

/** The command of the shell that opens the dialog of the keyboard shortcuts. */
export const CHANGE_SHORTCUTS_COMMAND = commandName("core.changeShortcuts");

/** The shortcut that opens the command palette; no command takes it. */
export const PALETTE_SHORTCUT = shortcut("Ctrl+K");

/**
 * The commands the shell offers in the workspace shown: every client action,
 * and a command calling an operation only if the user may call it there.
 */
export function offeredCommands(
	commands: readonly ShellCommand[],
	executableOperations: ReadonlySet<string>,
): readonly ShellCommand[] {
	return commands.filter(
		({ action }) =>
			action.kind === "client" || executableOperations.has(action.operation),
	);
}

/** Which shortcut triggers which command for the user. */
export type CommandShortcuts = {
	/** The shortcut of the command, `null` for none. */
	shortcutOf(command: CommandName): Shortcut | null;
	/** The command the shortcut triggers, `undefined` for none. */
	commandAt(shortcut: Shortcut): CommandName | undefined;
};

/**
 * The shortcuts of the commands: the user's own, which may be none, before
 * the default; a default goes to the first command declaring it, unless the
 * user chose it for a command or it opens the palette.
 */
export function resolveShortcuts(
	commands: readonly ShellCommand[],
	personal: ReadonlyMap<CommandName, Shortcut | null>,
): CommandShortcuts {
	const commandsAt = new Map<Shortcut, CommandName>();
	for (const [command, shortcut] of personal)
		if (shortcut !== null && shortcut !== PALETTE_SHORTCUT)
			commandsAt.set(shortcut, command);
	for (const { id, defaultShortcut } of commands)
		if (
			!personal.has(id) &&
			defaultShortcut !== null &&
			defaultShortcut !== PALETTE_SHORTCUT &&
			!commandsAt.has(defaultShortcut)
		)
			commandsAt.set(defaultShortcut, id);
	const shortcutsOf = new Map(
		[...commandsAt].map(([shortcut, command]) => [command, shortcut]),
	);
	return {
		shortcutOf: (command) => shortcutsOf.get(command) ?? null,
		commandAt: (shortcut) => commandsAt.get(shortcut),
	};
}

/** The commands whose title holds each word of the query, in any case, sorted by title. */
export function matchingCommands(
	commands: readonly ShellCommand[],
	query: string,
): readonly ShellCommand[] {
	const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
	return commands
		.filter(({ title }) => {
			const lowered = title.toLocaleLowerCase();
			return words.every((word) => lowered.includes(word));
		})
		.toSorted(byTitle);
}

/** Orders commands by their title, as the user reads them in the shell. */
export function byTitle(left: ShellCommand, right: ShellCommand): number {
	return left.title.localeCompare(right.title);
}

/** What the shell needs to run a command. */
export type CommandRunner = {
	readonly shell: CommandContext;
	/** Calls the operation on the workspace shown; rejects with `UnexpectedResponseError` when the instance refuses it. */
	readonly callOperation: (operation: string, input: unknown) => Promise<void>;
	/** Receives any failure but a refused call, such as a client action that throws. */
	readonly reportError: (error: unknown) => void;
};

/** How running a command ended, as the shell tells the user. */
export type CommandOutcome = "done" | "failed";

/** Runs the command; a failure ends as `failed`, and a defect also goes to `reportError`. */
export async function runCommand(
	command: ShellCommand,
	{ shell, callOperation, reportError }: CommandRunner,
): Promise<CommandOutcome> {
	const { action } = command;
	try {
		switch (action.kind) {
			case "client":
				action.run(shell);
				break;
			case "operation":
				await callOperation(action.operation, action.input());
				break;
		}
		return "done";
	} catch (error) {
		reportDefect(error, reportError);
		return "failed";
	}
}
