import {
	isKeyWithoutShortcut,
	type Shortcut,
	shortcutOf,
} from "@workbench/sdk";
import { Button, useMessages } from "@workbench/ui";
import { type KeyboardEvent, type RefObject, useId, useReducer } from "react";
import type { CommandName } from "../command-name.ts";
import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";
import type { ShellCommand } from "./client-plugins.ts";
import type { CommandShortcuts, PersonalShortcuts } from "./commands.ts";
import type { ShortcutChange, ShortcutChangeAnswer } from "./commands-api.ts";
import { filled, SHELL_MESSAGES } from "./messages.ts";
import { reportDefect } from "./session.ts";

type ShellMessages = (typeof SHELL_MESSAGES)["en"];

const NOT_LOADED_TEXTS: Readonly<
	Record<Exclude<PersonalShortcuts["kind"], "loaded">, keyof ShellMessages>
> = {
	loading: "shortcutsLoading",
	failed: "shortcutsLoadFailed",
};

const NO_PERSONAL_SHORTCUTS: ReadonlyMap<CommandName, Shortcut | null> =
	new Map();

/**
 * A button of the dialog wraps its label: the labels name a command and can be
 * wider than a narrow viewport (WCAG 2.2 SC 1.4.10).
 */
const WRAPPING_BUTTON =
	"h-auto min-h-8 shrink py-1 whitespace-normal text-left";

type RecordingProblem =
	| { readonly kind: "needs_modifier" }
	| {
			readonly kind: "taken";
			readonly shortcut: Shortcut;
			readonly holder: string;
	  }
	| { readonly kind: "reserved"; readonly shortcut: Shortcut };

/**
 * What the dialog is doing: nothing, recording the keys of the shortcut of
 * one command (`title` names it, `problem` is why the keys pressed last were
 * refused), saving one change, or showing how the change saved last ended.
 */
export type ShortcutsDialogState =
	| { readonly kind: "idle" }
	| {
			readonly kind: "recording";
			readonly command: CommandName;
			readonly title: string;
			readonly problem: RecordingProblem | null;
	  }
	| { readonly kind: "saving"; readonly change: ShortcutChange }
	| { readonly kind: "saved" }
	| { readonly kind: "not_saved" };

export type ShortcutsDialogEvent =
	| {
			readonly kind: "recordingStarted";
			readonly command: CommandName;
			readonly title: string;
	  }
	| { readonly kind: "recordingCancelled" }
	| { readonly kind: "keyRefused"; readonly problem: RecordingProblem }
	| { readonly kind: "changeRequested"; readonly change: ShortcutChange }
	| {
			readonly kind: "changeSettled";
			readonly change: ShortcutChange;
			readonly outcome: "saved" | "not_saved";
	  }
	| { readonly kind: "dialogClosed" };

export const IDLE_SHORTCUTS_DIALOG: ShortcutsDialogState = { kind: "idle" };

/**
 * The state of the dialog after `event`. A change counts as settled only
 * while it is the very one being saved (the same object as in
 * `changeRequested`): the answer to a change the user has moved on from, by
 * closing the dialog, recording anew or requesting another change, is
 * ignored.
 */
export function shortcutsDialogAfter(
	state: ShortcutsDialogState,
	event: ShortcutsDialogEvent,
): ShortcutsDialogState {
	switch (event.kind) {
		case "recordingStarted":
			return {
				kind: "recording",
				command: event.command,
				title: event.title,
				problem: null,
			};
		case "recordingCancelled":
			return state.kind === "recording" ? IDLE_SHORTCUTS_DIALOG : state;
		case "keyRefused":
			return state.kind === "recording"
				? { ...state, problem: event.problem }
				: state;
		case "changeRequested":
			return { kind: "saving", change: event.change };
		case "changeSettled":
			return state.kind === "saving" && state.change === event.change
				? { kind: event.outcome }
				: state;
		case "dialogClosed":
			return IDLE_SHORTCUTS_DIALOG;
	}
}

function problemText(
	messages: ShellMessages,
	problem: RecordingProblem,
): string {
	switch (problem.kind) {
		case "needs_modifier":
			return messages.shortcutNeedsModifier;
		case "taken":
			return filled(messages.shortcutTaken, {
				shortcut: problem.shortcut,
				command: problem.holder,
			});
		case "reserved":
			return filled(messages.shortcutReserved, { shortcut: problem.shortcut });
	}
}

function noticeText(
	messages: ShellMessages,
	state: ShortcutsDialogState,
): string {
	switch (state.kind) {
		case "idle":
		case "saving":
			return "";
		case "recording":
			return state.problem === null
				? filled(messages.recordingShortcut, { command: state.title })
				: problemText(messages, state.problem);
		case "saved":
			return messages.shortcutSaved;
		case "not_saved":
			return messages.shortcutNotSaved;
	}
}

export type ShortcutsDialogProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly commands: readonly ShellCommand[];
	readonly titleOf: (command: CommandName) => string;
	readonly shortcuts: CommandShortcuts;
	readonly personal: PersonalShortcuts;
	readonly onChange: (change: ShortcutChange) => Promise<ShortcutChangeAnswer>;
};

export function ShortcutsDialog({
	dialog,
	commands,
	titleOf,
	shortcuts,
	personal,
	onChange,
}: ShortcutsDialogProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	const otherHeadingId = useId();
	const [state, dispatch] = useReducer(
		shortcutsDialogAfter,
		IDLE_SHORTCUTS_DIALOG,
	);
	const personalByCommand =
		personal.kind === "loaded" ? personal.shortcuts : NO_PERSONAL_SHORTCUTS;
	const offeredIds = new Set(commands.map(({ id }) => id));
	const notOffered = [...personalByCommand].flatMap(([command, own]) =>
		own === null || offeredIds.has(command) ? [] : [{ command, own }],
	);

	const change = (shortcutChange: ShortcutChange) => {
		dispatch({ kind: "changeRequested", change: shortcutChange });
		onChange(shortcutChange).then(
			(answer) =>
				dispatch({
					kind: "changeSettled",
					change: shortcutChange,
					outcome: answer === "changed" ? "saved" : "not_saved",
				}),
			(error: unknown) => {
				reportDefect(error, reportError);
				dispatch({
					kind: "changeSettled",
					change: shortcutChange,
					outcome: "not_saved",
				});
			},
		);
	};

	const record = (
		command: ShellCommand,
		event: KeyboardEvent<HTMLButtonElement>,
	) => {
		if (state.kind !== "recording" || state.command !== command.id) return;
		if (event.key === "Tab") {
			dispatch({ kind: "recordingCancelled" });
			return;
		}
		event.preventDefault();
		if (event.key === "Escape") {
			dispatch({ kind: "recordingCancelled" });
			return;
		}
		const shortcut = shortcutOf(event);
		if (shortcut === null) {
			if (!isKeyWithoutShortcut(event.key))
				dispatch({ kind: "keyRefused", problem: { kind: "needs_modifier" } });
			return;
		}
		if (shortcut === PALETTE_SHORTCUT) {
			dispatch({ kind: "keyRefused", problem: { kind: "reserved", shortcut } });
			return;
		}
		const holder = shortcuts.commandAt(shortcut);
		if (holder !== undefined && holder !== command.id) {
			dispatch({
				kind: "keyRefused",
				problem: { kind: "taken", shortcut, holder: titleOf(holder) },
			});
			return;
		}
		change({ kind: "own", command: command.id, shortcut });
	};

	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-busy={personal.kind === "loading"}
			onClose={() => dispatch({ kind: "dialogClosed" })}
			className="m-auto max-h-[90vh] w-[min(42rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			<h2 id={headingId} className="mb-3 font-semibold">
				{messages.keyboardShortcuts}
			</h2>
			{personal.kind !== "loaded" ? (
				<p>{messages[NOT_LOADED_TEXTS[personal.kind]]}</p>
			) : (
				<ul className="grid gap-3">
					{commands.map((command) => {
						const shortcut = shortcuts.shortcutOf(command.id);
						const shown = shortcut ?? messages.noShortcut;
						const values = { command: command.title };
						return (
							<li key={command.id} className="grid gap-1">
								<span className="font-medium">{command.title}</span>
								<span>
									{personalByCommand.has(command.id)
										? filled(messages.personalShortcut, { shortcut: shown })
										: shown}
								</span>
								<span className="flex flex-wrap gap-2">
									<Button
										variant="outline"
										size="sm"
										className={WRAPPING_BUTTON}
										onClick={() =>
											dispatch({
												kind: "recordingStarted",
												command: command.id,
												title: command.title,
											})
										}
										onKeyDown={(event) => record(command, event)}
									>
										{filled(messages.changeShortcut, values)}
									</Button>
									{shortcut === null ? null : (
										<Button
											variant="outline"
											size="sm"
											className={WRAPPING_BUTTON}
											onClick={() =>
												change({
													kind: "own",
													command: command.id,
													shortcut: null,
												})
											}
										>
											{filled(messages.removeShortcut, values)}
										</Button>
									)}
									{personalByCommand.has(command.id) ? (
										<Button
											variant="outline"
											size="sm"
											className={WRAPPING_BUTTON}
											onClick={() =>
												change({ kind: "default", command: command.id })
											}
										>
											{filled(messages.useDefaultShortcut, values)}
										</Button>
									) : null}
								</span>
							</li>
						);
					})}
				</ul>
			)}
			{notOffered.length === 0 ? null : (
				<section aria-labelledby={otherHeadingId} className="mt-4">
					<h3 id={otherHeadingId} className="mb-2 font-medium">
						{messages.otherPersonalShortcuts}
					</h3>
					<ul className="grid gap-2">
						{notOffered.map(({ command, own }) => (
							<li key={command} className="flex flex-wrap items-center gap-2">
								<span>
									{filled(messages.otherPersonalShortcut, {
										command: titleOf(command),
										shortcut: own,
									})}
								</span>
								<Button
									variant="outline"
									size="sm"
									className={WRAPPING_BUTTON}
									onClick={() => change({ kind: "default", command })}
								>
									{filled(messages.useDefaultShortcut, {
										command: titleOf(command),
									})}
								</Button>
							</li>
						))}
					</ul>
				</section>
			)}
			<p role="status" className="mt-3">
				{noticeText(messages, state)}
			</p>
			<Button
				className="mt-3"
				variant="ghost"
				onClick={() => dialog.current?.close()}
			>
				{messages.closeKeyboardShortcuts}
			</Button>
		</dialog>
	);
}
