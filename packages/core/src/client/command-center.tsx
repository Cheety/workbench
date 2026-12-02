import { type Shortcut, shortcutOf } from "@workbench/sdk";
import type { CommandContext } from "@workbench/sdk/client";
import { Button, useMessages } from "@workbench/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommandName } from "../command-name.ts";
import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { CommandPalette } from "./command-palette.tsx";
import {
	byTitle,
	CHANGE_SHORTCUTS_COMMAND,
	offeredCommands,
	resolveShortcuts,
	runCommand,
} from "./commands.ts";
import {
	callOnWorkspace,
	changeShortcut,
	listExecutableOperations,
	listShortcuts,
	type ShortcutChange,
} from "./commands-api.ts";
import { latestRequest } from "./latest-request.ts";
import { SHELL_MESSAGES } from "./messages.ts";
import { reportDefect, type Session } from "./session.ts";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";

export type CommandCenterProps = {
	readonly session: Session;
	/** The workspace shown, on which a command calls its operation; `null` for none. */
	readonly workspace: string | null;
	/** The commands of the shell and of the active plugins. */
	readonly commands: readonly ShellCommand[];
	readonly shell: CommandContext;
};

const NO_OPERATIONS: ReadonlySet<string> = new Set();

type ExecutableOperations = {
	readonly workspace: string | null;
	readonly operations: ReadonlySet<string>;
};

const NO_PERSONAL_SHORTCUTS: ReadonlyMap<CommandName, Shortcut | null> =
	new Map();

function withCommand(text: string, command: string): string {
	return text.replace("{command}", () => command);
}

/** A command calling an operation ran while no workspace was shown, which the shell never offers. */
export class NoWorkspaceShownError extends Error {
	constructor(operation: string) {
		super(`the operation ${operation} needs a workspace, and none is shown`);
		this.name = "NoWorkspaceShownError";
	}
}

function isInDialog(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("dialog") !== null;
}

const INPUT_TYPES_WITHOUT_TEXT: ReadonlySet<string> = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

/** Whether the user types text into the target, where a key press belongs to the text. */
function isTyping(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable || target instanceof HTMLTextAreaElement)
		return true;
	return (
		target instanceof HTMLInputElement &&
		!INPUT_TYPES_WITHOUT_TEXT.has(target.type)
	);
}

/**
 * The commands of the shell: the palette, the dialog of the keyboard
 * shortcuts, the shortcuts themselves and what the last command did.
 */
export function CommandCenter({
	session,
	workspace,
	commands,
	shell,
}: CommandCenterProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const palette = useRef<HTMLDialogElement>(null);
	const shortcutsDialog = useRef<HTMLDialogElement>(null);
	const [executable, setExecutable] = useState<ExecutableOperations>({
		workspace: null,
		operations: NO_OPERATIONS,
	});
	const [personal, setPersonal] = useState(NO_PERSONAL_SHORTCUTS);
	const [outcome, setOutcome] = useState("");
	const [executableRequests] = useState(latestRequest);
	const [personalRequests] = useState(latestRequest);

	const refreshExecutable = useCallback(() => {
		const isLatest = executableRequests.start();
		if (workspace === null) return;
		listExecutableOperations(workspace).then(
			(operations) => {
				if (isLatest()) setExecutable({ workspace, operations });
			},
			(error) => {
				reportDefect(error, reportError);
				if (isLatest()) setExecutable({ workspace, operations: NO_OPERATIONS });
			},
		);
	}, [workspace, executableRequests]);
	useEffect(refreshExecutable, [refreshExecutable]);
	const isExecutableKnown =
		workspace === null || executable.workspace === workspace;
	const executableHere =
		executable.workspace === workspace ? executable.operations : NO_OPERATIONS;

	const refreshPersonal = useCallback(() => {
		const isLatest = personalRequests.start();
		return listShortcuts(session).then(
			(shortcuts) => {
				if (isLatest()) setPersonal(shortcuts);
			},
			(error) => {
				reportDefect(error, reportError);
				setOutcome(messages.shortcutsLoadFailed);
			},
		);
	}, [session, messages, personalRequests]);
	useEffect(() => {
		void refreshPersonal();
	}, [refreshPersonal]);

	const openPalette = useCallback(() => {
		refreshExecutable();
		palette.current?.showModal();
	}, [refreshExecutable]);

	const allCommands = useMemo(
		(): readonly ShellCommand[] => [
			...commands,
			{
				id: CHANGE_SHORTCUTS_COMMAND,
				title: messages.changeKeyboardShortcuts,
				defaultShortcut: null,
				action: {
					kind: "client",
					run: () => shortcutsDialog.current?.showModal(),
				},
			},
		],
		[commands, messages],
	);
	const offered = useMemo(
		() => offeredCommands(allCommands, executableHere),
		[allCommands, executableHere],
	);
	const shortcuts = useMemo(
		() => resolveShortcuts(allCommands, personal),
		[allCommands, personal],
	);

	const run = useCallback(
		(command: ShellCommand) => {
			void runCommand(command, {
				shell,
				callOperation: async (operation, input) => {
					if (workspace === null) throw new NoWorkspaceShownError(operation);
					await callOnWorkspace(session, workspace, operation, input);
				},
				reportError,
			}).then((outcome) =>
				setOutcome(
					withCommand(
						outcome === "done" ? messages.commandDone : messages.commandFailed,
						command.title,
					),
				),
			);
		},
		[messages, shell, session, workspace],
	);

	const onShortcut = useRef<(event: KeyboardEvent) => void>(() => {});
	onShortcut.current = (event) => {
		if (event.defaultPrevented || event.repeat || isInDialog(event.target))
			return;
		const shortcut = shortcutOf(event);
		if (shortcut === null) return;
		if (shortcut === PALETTE_SHORTCUT) {
			event.preventDefault();
			openPalette();
			return;
		}
		if (isTyping(event.target)) return;
		const id = shortcuts.commandAt(shortcut);
		const command = offered.find((each) => each.id === id);
		if (command === undefined) return;
		event.preventDefault();
		run(command);
	};
	useEffect(() => {
		const listener = (event: KeyboardEvent) => onShortcut.current(event);
		window.addEventListener("keydown", listener);
		return () => window.removeEventListener("keydown", listener);
	}, []);

	const titles = useMemo(
		() => new Map(allCommands.map(({ id, title }) => [id, title])),
		[allCommands],
	);
	const change = async (shortcutChange: ShortcutChange) => {
		const answer = await changeShortcut(session, shortcutChange);
		await refreshPersonal();
		return answer;
	};

	return (
		<>
			<Button
				variant="outline"
				size="sm"
				aria-haspopup="dialog"
				aria-keyshortcuts="Control+K"
				onClick={openPalette}
			>
				{messages.commands}
			</Button>
			<Button
				variant="outline"
				size="sm"
				aria-haspopup="dialog"
				onClick={() => shortcutsDialog.current?.showModal()}
			>
				{messages.keyboardShortcuts}
			</Button>
			<p role="status">{outcome}</p>
			<CommandPalette
				dialog={palette}
				commands={offered}
				isLoading={!isExecutableKnown}
				shortcuts={shortcuts}
				onRun={run}
			/>
			<ShortcutsDialog
				dialog={shortcutsDialog}
				commands={offered.toSorted(byTitle)}
				titleOf={(id) => titles.get(id) ?? id}
				shortcuts={shortcuts}
				personal={new Set(personal.keys())}
				onChange={change}
			/>
		</>
	);
}
