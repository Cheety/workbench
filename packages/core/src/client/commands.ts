import type { Shortcut } from "@workbench/sdk";
import type { CommandContext } from "@workbench/sdk/client";
import { type CommandName, commandName } from "../command-name.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { MissingChunkError } from "./plugin-chunks.ts";
import { reportDefect } from "./session.ts";

export const RESET_LAYOUT_COMMAND = commandName("core.resetLayout");

export const CHANGE_SHORTCUTS_COMMAND = commandName("core.changeShortcuts");

export const SHOW_LINKS_COMMAND = commandName("core.showLinks");

import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";

export function offeredCommands(
	commands: readonly ShellCommand[],
	executableOperations: ReadonlySet<string>,
): readonly ShellCommand[] {
	return commands.filter(
		({ action }) =>
			action.kind === "client" || executableOperations.has(action.operation),
	);
}

/**
 * The personal shortcuts of the user as far as the shell knows them: until
 * they are loaded, no default shortcut can be trusted, since a personal one may
 * replace it.
 */
export type PersonalShortcuts =
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| {
			readonly kind: "loaded";
			readonly shortcuts: ReadonlyMap<CommandName, Shortcut | null>;
	  };

export type CommandShortcuts = {
	shortcutOf(command: CommandName): Shortcut | null;
	commandAt(shortcut: Shortcut): CommandName | undefined;
};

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

export function byTitle(left: ShellCommand, right: ShellCommand): number {
	return left.title.localeCompare(right.title);
}

export type CommandRunner = {
	readonly shell: CommandContext;
	readonly callOperation: (operation: string, input: unknown) => Promise<void>;
	readonly reportError: (error: unknown) => void;
};

export type CommandOutcome = "done" | "chunk_missing" | "failed";

export async function runCommand(
	command: ShellCommand,
	{ shell, callOperation, reportError }: CommandRunner,
): Promise<CommandOutcome> {
	const { action } = command;
	try {
		switch (action.kind) {
			case "client":
				await action.run(shell);
				break;
			case "operation":
				await callOperation(action.operation, await action.input());
				break;
		}
		return "done";
	} catch (error) {
		reportDefect(error, reportError);
		return error instanceof MissingChunkError ? "chunk_missing" : "failed";
	}
}
