import { Button, useMessages } from "@workbench/ui";
import { useId } from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import type { Workspace } from "./workspace-api.ts";

export type LayoutBarProps = {
	readonly workspaces: readonly Workspace[];
	readonly workspace: string | null;
	readonly replacingPlugin: string | null;
	readonly isSaveFailed: boolean;
	readonly onSwitchWorkspace: (workspace: string) => void;
	readonly onReset: () => void;
};

export function LayoutBar({
	workspaces,
	workspace,
	replacingPlugin,
	isSaveFailed,
	onSwitchWorkspace,
	onReset,
}: LayoutBarProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const workspaceId = useId();
	return (
		<section
			aria-label={messages.workspaceAndLayout}
			className="flex flex-wrap items-center gap-4 border-t px-4 py-1 text-sm"
		>
			{workspace === null ? (
				<p>{messages.noWorkspace}</p>
			) : (
				<div className="flex items-center gap-2">
					<label htmlFor={workspaceId}>{messages.workspace}</label>
					<select
						id={workspaceId}
						value={workspace}
						onChange={(event) => onSwitchWorkspace(event.target.value)}
						className="h-8 rounded-md border border-input bg-background px-2"
					>
						{workspaces.map(({ id, name }) => (
							<option key={id} value={id}>
								{name}
							</option>
						))}
					</select>
				</div>
			)}
			{replacingPlugin === null ? null : (
				<p>
					{messages.layoutReplacesDefault.replace(
						"{plugin}",
						() => replacingPlugin,
					)}
				</p>
			)}
			<Button variant="outline" size="sm" onClick={onReset}>
				{messages.resetLayout}
			</Button>
			<p role="status">{isSaveFailed ? messages.layoutNotSaved : ""}</p>
		</section>
	);
}
