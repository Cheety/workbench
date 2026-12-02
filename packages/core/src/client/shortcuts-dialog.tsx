import {
	isKeyWithoutShortcut,
	type Shortcut,
	shortcutOf,
} from "@workbench/sdk";
import { Button, useMessages } from "@workbench/ui";
import { type KeyboardEvent, type RefObject, useId, useState } from "react";
import type { CommandName } from "../command-name.ts";
import { PALETTE_SHORTCUT } from "../palette-shortcut.ts";
import type { ShellCommand } from "./client-plugins.ts";
import type { CommandShortcuts, PersonalShortcuts } from "./commands.ts";
import type { ShortcutChange, ShortcutChangeAnswer } from "./commands-api.ts";
import { SHELL_MESSAGES } from "./messages.ts";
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

export type ShortcutNotice =
	| { readonly kind: "none" }
	| { readonly kind: "recording"; readonly command: string }
	| { readonly kind: "needs_modifier" }
	| {
			readonly kind: "taken";
			readonly shortcut: Shortcut;
			readonly command: string;
	  }
	| { readonly kind: "reserved"; readonly shortcut: Shortcut }
	| { readonly kind: "saved" }
	| { readonly kind: "not_saved" };

function filled(
	text: string,
	values: Readonly<Record<string, string>>,
): string {
	return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
		Object.hasOwn(values, name) ? (values[name] ?? placeholder) : placeholder,
	);
}

function noticeText(messages: ShellMessages, notice: ShortcutNotice): string {
	switch (notice.kind) {
		case "none":
			return "";
		case "recording":
			return filled(messages.recordingShortcut, { command: notice.command });
		case "needs_modifier":
			return messages.shortcutNeedsModifier;
		case "taken":
			return filled(messages.shortcutTaken, {
				shortcut: notice.shortcut,
				command: notice.command,
			});
		case "reserved":
			return filled(messages.shortcutReserved, { shortcut: notice.shortcut });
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
	const [recording, setRecording] = useState<string | null>(null);
	const [notice, setNotice] = useState<ShortcutNotice>({ kind: "none" });
	const personalByCommand =
		personal.kind === "loaded" ? personal.shortcuts : NO_PERSONAL_SHORTCUTS;
	const offeredIds = new Set(commands.map(({ id }) => id));
	const notOffered = [...personalByCommand].flatMap(([command, own]) =>
		own === null || offeredIds.has(command) ? [] : [{ command, own }],
	);

	const change = (shortcutChange: ShortcutChange) => {
		onChange(shortcutChange).then(
			(answer) =>
				setNotice({ kind: answer === "changed" ? "saved" : "not_saved" }),
			(error) => {
				reportDefect(error, reportError);
				setNotice({ kind: "not_saved" });
			},
		);
	};

	const record = (
		command: ShellCommand,
		event: KeyboardEvent<HTMLButtonElement>,
	) => {
		if (recording !== command.id) return;
		if (event.key === "Tab") {
			setRecording(null);
			setNotice({ kind: "none" });
			return;
		}
		event.preventDefault();
		if (event.key === "Escape") {
			setRecording(null);
			setNotice({ kind: "none" });
			return;
		}
		const shortcut = shortcutOf(event);
		if (shortcut === null) {
			if (!isKeyWithoutShortcut(event.key))
				setNotice({ kind: "needs_modifier" });
			return;
		}
		if (shortcut === PALETTE_SHORTCUT) {
			setNotice({ kind: "reserved", shortcut });
			return;
		}
		const holder = shortcuts.commandAt(shortcut);
		if (holder !== undefined && holder !== command.id) {
			setNotice({ kind: "taken", shortcut, command: titleOf(holder) });
			return;
		}
		setRecording(null);
		change({ kind: "own", command: command.id, shortcut });
	};

	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			aria-busy={personal.kind === "loading"}
			onClose={() => {
				setRecording(null);
				setNotice({ kind: "none" });
			}}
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
										onClick={() => {
											setRecording(command.id);
											setNotice({ kind: "recording", command: command.title });
										}}
										onKeyDown={(event) => record(command, event)}
									>
										{filled(messages.changeShortcut, values)}
									</Button>
									{shortcut === null ? null : (
										<Button
											variant="outline"
											size="sm"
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
				{noticeText(messages, notice)}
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
