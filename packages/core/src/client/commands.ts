import type { Shortcut } from "@workbench/sdk";
import type { ShellCommand } from "./client-plugins.ts";

/** The shortcut that opens the command palette; no command takes it. */
export const PALETTE_SHORTCUT: Shortcut = "Ctrl+K";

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
	shortcutOf(command: string): Shortcut | null;
	/** The command the shortcut triggers, `undefined` for none. */
	commandAt(shortcut: Shortcut): string | undefined;
};

/**
 * The shortcuts of the commands: the user's own, which may be none, before
 * the default; a default goes to the first command declaring it, unless the
 * user chose it for a command or it opens the palette.
 */
export function resolveShortcuts(
	commands: readonly ShellCommand[],
	personal: ReadonlyMap<string, Shortcut | null>,
): CommandShortcuts {
	const commandsAt = new Map<Shortcut, string>([[PALETTE_SHORTCUT, ""]]);
	for (const [command, shortcut] of personal)
		if (shortcut !== null) commandsAt.set(shortcut, command);
	for (const { id, defaultShortcut } of commands)
		if (
			!personal.has(id) &&
			defaultShortcut !== null &&
			!commandsAt.has(defaultShortcut)
		)
			commandsAt.set(defaultShortcut, id);
	commandsAt.delete(PALETTE_SHORTCUT);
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
		.toSorted((left, right) => left.title.localeCompare(right.title));
}
