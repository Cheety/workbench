import { type Shortcut, shortcutOf } from "@workbench/sdk";
import type { CommandContext, WorkspaceId } from "@workbench/sdk/client";
import { Button, useMessages } from "@workbench/ui";
import { type RefObject, useCallback, useMemo, useRef, useState } from "react";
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
import { useHeld } from "./held-value.ts";
import { LinksDialog } from "./links-dialog.tsx";
import { Loadable, loadablesByKey, useLoadable } from "./loadable.ts";
import { filled, SHELL_MESSAGES, type ShellMessages } from "./messages.ts";
import type { ReloadPage } from "./plugin-chunks.ts";
import type { Session } from "./session.ts";
import { ShortcutsDialog } from "./shortcuts-dialog.tsx";
import { useWindowKeyDown } from "./use-window-key-down.ts";

export type CommandCenterProps = {
	readonly session: Session;
	readonly workspace: WorkspaceId | null;
	readonly commands: readonly ShellCommand[];
	readonly shell: CommandContext;
	readonly reloadPage: ReloadPage;
};

const NO_OPERATIONS: ReadonlySet<string> = new Set();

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
		chunk_missing: "commandChunkMissing",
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
	reloadPage,
}: CommandCenterProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const { ref: palette, show: showPalette } = useModalDialog();
	const { ref: shortcutsDialog, show: showShortcutsDialog } = useModalDialog();
	const { ref: linksDialog, show: showLinksDialog } = useModalDialog();
	const [announcement, setAnnouncement] =
		useState<Announcement>(NOTHING_ANNOUNCED);
	const [executableIn] = useState(() =>
		loadablesByKey(listExecutableOperations, reportError),
	);
	const executable = workspace === null ? null : executableIn(workspace);
	const listedExecutable = useLoadable(executable);
	const executableHere =
		listedExecutable?.kind === "loaded"
			? listedExecutable.value
			: NO_OPERATIONS;
	const listedShortcuts = useHeld(
		[session],
		(session) => new Loadable(() => listShortcuts(session), reportError),
	);
	const listed = useLoadable(listedShortcuts);
	const personal = useMemo(
		(): PersonalShortcuts =>
			listed.kind === "loaded"
				? { kind: "loaded", shortcuts: listed.value }
				: listed,
		[listed],
	);

	const openPalette = useCallback(() => {
		void executable?.invalidate();
		showPalette();
	}, [executable, showPalette]);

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
		await listedShortcuts.invalidate();
		return answer;
	};
	const shownAnnouncement =
		announcement.kind === "none" && personal.kind === "failed"
			? SHORTCUTS_NOT_LOADED
			: announcement;
	const isChunkMissing =
		shownAnnouncement.kind === "command_run" &&
		shownAnnouncement.outcome === "chunk_missing";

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
			<div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
				<p
					role="status"
					className="min-w-0 max-w-full hyphens-auto wrap-anywhere"
				>
					{announcementText(messages, shownAnnouncement)}
				</p>
				{isChunkMissing ? (
					<Button size="sm" onClick={reloadPage}>
						{messages.reloadPage}
					</Button>
				) : null}
			</div>
			<CommandPalette
				dialog={palette}
				commands={offered}
				isLoading={listedExecutable?.kind === "loading"}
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
