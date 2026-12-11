import { Button, Input, useMessages } from "@workbench/ui";
import {
	type KeyboardEvent,
	type RefObject,
	useId,
	useMemo,
	useState,
} from "react";
import type { ShellCommand } from "./client-plugins.ts";
import { type CommandShortcuts, matchingCommands } from "./commands.ts";
import { SHELL_MESSAGES } from "./messages.ts";

export type CommandPaletteProps = {
	readonly dialog: RefObject<HTMLDialogElement | null>;
	readonly commands: readonly ShellCommand[];
	readonly isLoading: boolean;
	readonly shortcuts: CommandShortcuts;
	readonly onRun: (command: ShellCommand) => void;
};

const STEPS: Readonly<Record<string, number>> = {
	ArrowDown: 1,
	ArrowUp: -1,
};

export function CommandPalette({
	dialog,
	commands,
	isLoading,
	shortcuts,
	onRun,
}: CommandPaletteProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	const listId = useId();
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const matching = useMemo(
		() => matchingCommands(commands, query),
		[commands, query],
	);
	const activeIndex = Math.min(active, matching.length - 1);
	const optionId = (index: number) => `${listId}-${index}`;

	const reset = () => {
		setQuery("");
		setActive(0);
	};

	const close = () => {
		reset();
		dialog.current?.close();
	};

	const run = (command: ShellCommand | undefined) => {
		if (command === undefined) return;
		close();
		onRun(command);
	};

	const navigate = (event: KeyboardEvent<HTMLInputElement>) => {
		const step = STEPS[event.key];
		if (step !== undefined && matching.length > 0) {
			event.preventDefault();
			setActive((activeIndex + step + matching.length) % matching.length);
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			run(matching[activeIndex]);
		}
	};

	return (
		<dialog
			ref={dialog}
			aria-labelledby={headingId}
			onCancel={reset}
			onClose={() => {
				if (dialog.current?.open) return;
				reset();
			}}
			className="m-auto mt-[15vh] max-h-[82vh] w-[min(36rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
		>
			<h2 id={headingId} className="mb-3 font-semibold">
				{messages.commands}
			</h2>
			<Input
				role="combobox"
				aria-label={messages.searchCommands}
				aria-expanded={matching.length > 0}
				aria-controls={listId}
				aria-autocomplete="list"
				aria-activedescendant={
					activeIndex < 0 ? undefined : optionId(activeIndex)
				}
				autoComplete="off"
				value={query}
				onChange={(event) => {
					setQuery(event.target.value);
					setActive(0);
				}}
				onKeyDown={navigate}
			/>
			<div
				id={listId}
				role="listbox"
				aria-label={messages.commands}
				aria-busy={isLoading}
				className="mt-2 grid gap-1"
			>
				{matching.map((command, index) => {
					const shortcut = shortcuts.shortcutOf(command.id);
					return (
						<div
							key={command.id}
							id={optionId(index)}
							role="option"
							tabIndex={-1}
							aria-selected={index === activeIndex}
							onClick={() => run(command)}
							onKeyDown={(event) => {
								if (event.key === "Enter") run(command);
							}}
							className="flex min-h-8 cursor-pointer flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-md px-2 py-1 hyphens-auto wrap-anywhere aria-selected:bg-accent aria-selected:text-accent-foreground"
						>
							<span>{command.title}</span>
							{shortcut === null ? null : (
								<kbd className="rounded border px-1 font-mono text-xs">
									{shortcut}
								</kbd>
							)}
						</div>
					);
				})}
			</div>
			<p role="status" className="mt-2">
				{matching.length === 0 ? messages.noMatchingCommand : ""}
			</p>
			<Button className="mt-3" variant="ghost" onClick={close}>
				{messages.closeCommands}
			</Button>
		</dialog>
	);
}
