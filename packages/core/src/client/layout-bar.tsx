import type { WorkspaceId } from "@workbench/sdk/client";
import { Button, Input, Label, useMessages } from "@workbench/ui";
import { type FormEvent, useId } from "react";
import { SHELL_MESSAGES } from "./messages.ts";
import { workspaceLayoutAddress } from "./shell-address.ts";
import type { Workspace, WorkspaceLayoutSummary } from "./workspace-api.ts";
import type { Publication } from "./workspace-layout.ts";

export type LayoutBarProps = {
	readonly workspaces: readonly Workspace[];
	readonly workspace: WorkspaceId | null;
	readonly replacingPlugin: string | null;
	readonly isSaveFailed: boolean;
	readonly workspaceLayouts: readonly WorkspaceLayoutSummary[];
	readonly opened: WorkspaceLayoutSummary | null;
	readonly isWorkspaceLayoutMissing: boolean;
	readonly publication: Publication | null;
	readonly canPublish: boolean;
	readonly onSwitchWorkspace: (workspace: WorkspaceId) => void;
	readonly onReset: () => void;
	readonly onAdopt: () => void;
	readonly onPublish: (name: string) => void;
};

type ShellMessages = (typeof SHELL_MESSAGES)["en"];

function withName(text: string, name: string): string {
	return text.replace("{name}", () => name);
}

function publicationText(
	messages: ShellMessages,
	publication: Publication | null,
): string {
	if (publication === null) return "";
	switch (publication.kind) {
		case "publishing":
			return messages.publishing;
		case "published":
			return withName(
				messages.layoutPublished,
				publication.workspaceLayout.name,
			);
		case "forbidden":
			return messages.publishForbidden;
		case "failed":
			return messages.publishFailed;
	}
}

/** The name the form to publish holds; a field without text holds none. */
export function nameIn(form: FormData): string {
	const name = form.get("name");
	return typeof name === "string" ? name : "";
}

export function LayoutBar({
	workspaces,
	workspace,
	replacingPlugin,
	isSaveFailed,
	workspaceLayouts,
	opened,
	isWorkspaceLayoutMissing,
	publication,
	canPublish,
	onSwitchWorkspace,
	onReset,
	onAdopt,
	onPublish,
}: LayoutBarProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const workspaceId = useId();
	const nameId = useId();
	const publish = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		onPublish(nameIn(new FormData(event.currentTarget)));
	};
	return (
		<section
			aria-label={messages.workspaceAndLayout}
			className="flex flex-wrap items-center gap-4 border-t px-4 py-1 text-sm"
		>
			{workspace === null ? (
				<p>{messages.noWorkspace}</p>
			) : (
				<div className="flex min-w-0 max-w-full items-center gap-2">
					<label htmlFor={workspaceId}>{messages.workspace}</label>
					<select
						id={workspaceId}
						value={workspace}
						onChange={(event) => {
							const chosen = workspaces.find(
								({ id }) => id === event.target.value,
							);
							if (chosen !== undefined) onSwitchWorkspace(chosen.id);
						}}
						className="h-8 min-w-0 max-w-full rounded-md border border-input bg-background px-2"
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
			{opened === null ? null : (
				<div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
					<p className="min-w-0 wrap-anywhere">
						{withName(messages.workspaceLayoutOpened, opened.name)}
					</p>
					<Button variant="outline" size="sm" onClick={onAdopt}>
						{messages.adoptWorkspaceLayout}
					</Button>
				</div>
			)}
			{workspace === null || workspaceLayouts.length === 0 ? null : (
				<nav aria-label={messages.workspaceLayouts}>
					<ul className="flex flex-wrap gap-2">
						{workspaceLayouts.map(({ id, name }) => (
							<li key={id}>
								<a
									href={workspaceLayoutAddress({
										workspace,
										workspaceLayout: id,
									})}
									className="underline wrap-anywhere"
								>
									{name}
								</a>
							</li>
						))}
					</ul>
				</nav>
			)}
			{workspace === null ? null : (
				<form className="flex flex-wrap items-center gap-2" onSubmit={publish}>
					<Label htmlFor={nameId}>{messages.workspaceLayoutName}</Label>
					<Input
						id={nameId}
						name="name"
						required
						maxLength={100}
						className="h-8 w-48"
					/>
					<Button
						type="submit"
						variant="outline"
						size="sm"
						disabled={!canPublish}
					>
						{messages.publishLayout}
					</Button>
				</form>
			)}
			<p role="status">
				{isWorkspaceLayoutMissing ? messages.workspaceLayoutMissing : ""}
			</p>
			<p role="status" className="min-w-0 wrap-anywhere">
				{publicationText(messages, publication)}
			</p>
			<p role="status">{isSaveFailed ? messages.layoutNotSaved : ""}</p>
		</section>
	);
}
