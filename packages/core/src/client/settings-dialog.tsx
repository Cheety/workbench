import { Button, useMessages } from "@workbench/ui";
import { useId, useRef, useState } from "react";
import type { SettingLabelsByName } from "./client-plugins.ts";
import { useHeld } from "./held-value.ts";
import type { Loadable } from "./loadable.ts";
import { SHELL_MESSAGES } from "./messages.ts";
import type { Session } from "./session.ts";
import {
	changeSetting,
	type ListedSetting,
	listInstanceSettings,
	listPersonalSettings,
	listSettings,
} from "./settings-api.ts";
import {
	SettingsEditor,
	type SettingsState,
	UNOPENED_SETTINGS,
} from "./settings-editor.ts";
import { SettingsPanel } from "./settings-panel.tsx";

export type SettingsDialogProps = {
	readonly session: Session;
	readonly workspace: string | null;
	readonly labels: SettingLabelsByName;
	/** Loaded anew after each change of a setting, before the dialog shows it. */
	readonly personalSettings: Loadable<readonly ListedSetting[]>;
};

/**
 * The command that opens the settings of the user in the workspace shown, or
 * without one the personal settings.
 */
export function SettingsDialog({
	session,
	workspace,
	labels,
	personalSettings,
}: SettingsDialogProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const dialog = useRef<HTMLDialogElement>(null);
	const headingId = useId();
	const [state, setState] = useState<SettingsState>(UNOPENED_SETTINGS);
	const editor = useHeld(
		[session, personalSettings],
		(session, personalSettings) =>
			new SettingsEditor({
				api: {
					listSettings: (shown) => listSettings(session, shown),
					listPersonalSettings: () => listPersonalSettings(session),
					listInstanceSettings: () => listInstanceSettings(session),
					changeSetting: async (change) => {
						const answer = await changeSetting(session, change);
						if (answer === "changed") await personalSettings.invalidate();
						return answer;
					},
				},
				onChange: setState,
				reportError,
			}),
	);
	return (
		<>
			<Button
				variant="outline"
				size="sm"
				aria-haspopup="dialog"
				onClick={() => {
					editor.open(workspace);
					dialog.current?.showModal();
				}}
			>
				{messages.settings}
			</Button>
			<dialog
				ref={dialog}
				aria-labelledby={headingId}
				className="m-auto max-h-[90vh] w-[min(42rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
			>
				<h2 id={headingId} className="mb-3 font-semibold">
					{messages.settings}
				</h2>
				<SettingsPanel
					state={state}
					labels={labels}
					onSet={(level, setting, value) => editor.set(level, setting, value)}
					onClear={(level, setting) => editor.clear(level, setting)}
					onLock={(setting) => editor.lock(setting)}
					onUnlock={(setting) => editor.unlock(setting)}
					onShowInstance={() => editor.showInstance()}
				/>
				<Button
					className="mt-3"
					variant="ghost"
					onClick={() => dialog.current?.close()}
				>
					{messages.closeSettings}
				</Button>
			</dialog>
		</>
	);
}
