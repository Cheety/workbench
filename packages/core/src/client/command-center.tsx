import { type Shortcut, shortcutOf } from "@workbench/sdk";
import type { CommandContext } from "@workbench/sdk/client";
import { Button, useMessages } from "@workbench/ui";
import {
	type RefObject,
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
} from "react";
import type { CommandName } from "../command-name.ts";
import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";
import type { ShellCommand } from "./client-plugins.ts";
import { CommandPalette } from "./command-palette.tsx";
import {
	byTitle,
	CHANGE_SHORTCUTS_COMMAND,
	type CommandOutcome,
	offeredCommands,
	type PersonalShortcuts,
	resolveShortcuts,
	runCommand,
	SHOW_LINKS_COMMAND,
} from "./commands.ts";
import {
	callOnWorkspace,
	changeShortcut,
	listExecutableOperations,
	listShortcuts,
	type ShortcutChange,
} from "./commands-api.ts";
import { latestRequest } from "./latest-request.ts";
import { LinksDialog } from "./links-dialog.tsx";
import { filled, SHELL_MESSAGES, type ShellMessages } from "./messages.ts";
import { reportDefect, type Session } from "./session.ts";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";

export type CommandCenterProps = {
	readonly session: Session;
	readonly workspace: string | null;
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

type Announcement =
	| { readonly kind: "none" }
	| {
			readonly kind: "command_run";
			readonly title: string;
			readonly outcome: CommandOutcome;
	  }
	| { readonly kind: "shortcuts_not_loaded" };

const NOTHING_ANNOUNCED: Announcement = { kind: "none" };

const SHORTCUTS_NOT_LOADED: Announcement = { kind: "shortcuts_not_loaded" };

const COMMAND_RUN_TEXTS: Readonly<Record<CommandOutcome, keyof ShellMessages>> =
	{
		done: "commandDone",
		failed: "commandFailed",
	};

function announcementText(
	messages: ShellMessages,
	announcement: Announcement,
): string {
	switch (announcement.kind) {
		case "none":
			return "";
		case "command_run":
			return filled(messages[COMMAND_RUN_TEXTS[announcement.outcome]], {
				command: announcement.title,
			});
		case "shortcuts_not_loaded":
			return messages.shortcutsLoadFailed;
	}
}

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

function isTyping(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	if (target.isContentEditable || target instanceof HTMLTextAreaElement)
		return true;
	return (
		target instanceof HTMLInputElement &&
		!INPUT_TYPES_WITHOUT_TEXT.has(target.type)
	);
}

export function CommandCenter({
	session,
	workspace,
	commands,
	shell,
}: CommandCenterProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const { ref: palette, show: showPalette } = useModalDialog();
	const { ref: shortcutsDialog, show: showShortcutsDialog } = useModalDialog();
	const { ref: linksDialog, show: showLinksDialog } = useModalDialog();
	const [announcement, setAnnouncement] =
		useState<Announcement>(NOTHING_ANNOUNCED);
	const announceShortcutsNotLoaded = useCallback(
		() => setAnnouncement(SHORTCUTS_NOT_LOADED),
		[],
	);
	const {
		operations: executableHere,
		isKnown: isExecutableKnown,
		refresh: refreshExecutable,
	} = useExecutableOperations(workspace);
	const { personal, refresh: refreshPersonal } = usePersonalShortcuts(
		session,
		announceShortcutsNotLoaded,
	);

	const openPalette = useCallback(() => {
		refreshExecutable();
		showPalette();
	}, [refreshExecutable, showPalette]);

	const allCommands = useMemo(
		(): readonly ShellCommand[] => [
			...commands,
			{
				id: CHANGE_SHORTCUTS_COMMAND,
				title: messages.changeKeyboardShortcuts,
				defaultShortcut: null,
				action: {
					kind: "client",
					run: async () => showShortcutsDialog(),
				},
			},
			...(workspace === null
				? []
				: [
						{
							id: SHOW_LINKS_COMMAND,
							title: messages.showLinks,
							defaultShortcut: null,
							action: {
								kind: "client",
								run: async () => showLinksDialog(),
							},
						} satisfies ShellCommand,
					]),
		],
		[commands, messages, workspace, showShortcutsDialog, showLinksDialog],
	);
	const offered = useMemo(
		() => offeredCommands(allCommands, executableHere),
		[allCommands, executableHere],
	);
	const shortcuts = useMemo(
		() =>
			resolveShortcuts(
				allCommands,
				personal.kind === "loaded" ? personal.shortcuts : NO_PERSONAL_SHORTCUTS,
			),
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
				setAnnouncement({ kind: "command_run", title: command.title, outcome }),
			);
		},
		[shell, session, workspace],
	);

	useWindowKeyDown((event) => {
		if (event.defaultPrevented || event.repeat || isInDialog(event.target))
			return;
		const shortcut = shortcutOf(event);
		if (shortcut === null) return;
		if (shortcut === PALETTE_SHORTCUT) {
			event.preventDefault();
			openPalette();
			return;
		}
		if (isTyping(event.target) || personal.kind !== "loaded") return;
		const id = shortcuts.commandAt(shortcut);
		const command = offered.find((each) => each.id === id);
		if (command === undefined) return;
		event.preventDefault();
		run(command);
	});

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
				onClick={showShortcutsDialog}
			>
				{messages.keyboardShortcuts}
			</Button>
			{workspace === null ? null : (
				<Button
					variant="outline"
					size="sm"
					aria-haspopup="dialog"
					onClick={showLinksDialog}
				>
					{messages.links}
				</Button>
			)}
			<p role="status">{announcementText(messages, announcement)}</p>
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
				personal={personal}
				onChange={change}
			/>
			{workspace === null ? null : (
				<LinksDialog
					key={workspace}
					dialog={linksDialog}
					session={session}
					workspace={workspace}
				/>
			)}
		</>
	);
}

/**
 * Asks the instance which operations the user may execute in the shown
 * workspace, on mount, whenever the workspace changes and on `refresh()`.
 * Until the answer for the shown workspace arrives, `isKnown` is false and
 * `operations` is empty; without a workspace there is nothing to ask.
 */
function useExecutableOperations(workspace: string | null): {
	readonly operations: ReadonlySet<string>;
	readonly isKnown: boolean;
	readonly refresh: () => void;
} {
	const [executable, setExecutable] = useState<ExecutableOperations>({
		workspace: null,
		operations: NO_OPERATIONS,
	});
	const [requests] = useState(latestRequest);

	const refresh = useCallback(() => {
		const isLatest = requests.start();
		if (workspace === null) return;
		listExecutableOperations(workspace).then(
			(operations) => {
				if (isLatest()) setExecutable({ workspace, operations });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setExecutable({ workspace, operations: NO_OPERATIONS });
			},
		);
	}, [workspace, requests]);
	useEffect(refresh, [refresh]);

	return {
		operations:
			executable.workspace === workspace
				? executable.operations
				: NO_OPERATIONS,
		isKnown: workspace === null || executable.workspace === workspace,
		refresh,
	};
}

/**
 * Loads the personal shortcuts of the session's user on mount, whenever the
 * session changes and on `refresh()`. A failed load calls `onLoadFailed`,
 * which must stay the same function across renders: a new one loads anew.
 */
function usePersonalShortcuts(
	session: Session,
	onLoadFailed: () => void,
): {
	readonly personal: PersonalShortcuts;
	readonly refresh: () => Promise<void>;
} {
	const [personal, setPersonal] = useState<PersonalShortcuts>({
		kind: "loading",
	});
	const [requests] = useState(latestRequest);

	const refresh = useCallback(() => {
		const isLatest = requests.start();
		return listShortcuts(session).then(
			(shortcuts) => {
				if (isLatest()) setPersonal({ kind: "loaded", shortcuts });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (!isLatest()) return;
				setPersonal({ kind: "failed" });
				onLoadFailed();
			},
		);
	}, [session, onLoadFailed, requests]);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	return { personal, refresh };
}

/**
 * Hands every key pressed anywhere in the window to the `onKeyDown` of the
 * latest render, without re-registering the listener when it changes.
 */
function useWindowKeyDown(onKeyDown: (event: KeyboardEvent) => void): void {
	const handleKeyDown = useEffectEvent(onKeyDown);
	useEffect(() => {
		const listener = (event: KeyboardEvent) => handleKeyDown(event);
		window.addEventListener("keydown", listener);
		return () => window.removeEventListener("keydown", listener);
	}, []);
}

/**
 * A dialog the command center opens as modal: `ref` goes on its `<dialog>`,
 * `show()` opens it and is stable across renders. Call `show()` only from
 * events, since the dialog exists only after the first commit.
 */
function useModalDialog(): {
	readonly ref: RefObject<HTMLDialogElement | null>;
	readonly show: () => void;
} {
	const ref = useRef<HTMLDialogElement>(null);
	const show = useCallback(() => ref.current?.showModal(), []);
	return { ref, show };
}
