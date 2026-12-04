import { Button, useMessages } from "@workbench/ui";
import { type ReactNode, useId, useMemo, useRef, useState } from "react";
import type { ClientPlugins } from "./client-plugins.ts";
import { type DevPanelPlugin, devPanelOf } from "./dev-panel.ts";
import { latestRequest } from "./latest-request.ts";
import { SHELL_MESSAGES, type ShellMessages } from "./messages.ts";
import { listOverrides } from "./overrides.ts";
import { listPluginRegistrations } from "./registrations-api.ts";
import { reportDefect, type Session } from "./session.ts";

export type DevPanelState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| { readonly kind: "shown"; readonly plugins: readonly DevPanelPlugin[] };

export type DevPanelDialogProps = {
	readonly session: Session;
	readonly plugins: Pick<ClientPlugins, "views" | "commands">;
};

/**
 * The button that opens the registrations of the active plugins, asked anew
 * from the instance each time it opens.
 */
export function DevPanelDialog({ session, plugins }: DevPanelDialogProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const dialog = useRef<HTMLDialogElement>(null);
	const headingId = useId();
	const [state, setState] = useState<DevPanelState>({ kind: "loading" });
	const openings = useMemo(latestRequest, []);

	const open = () => {
		const isLatest = openings.start();
		setState({ kind: "loading" });
		dialog.current?.showModal();
		Promise.all([
			listPluginRegistrations(session),
			listOverrides(session),
		]).then(
			([registrations, overrides]) => {
				if (isLatest())
					setState({
						kind: "shown",
						plugins: devPanelOf(registrations, plugins, overrides),
					});
			},
			(error) => {
				reportDefect(error, reportError);
				if (isLatest()) setState({ kind: "failed" });
			},
		);
	};

	return (
		<>
			<Button variant="outline" size="sm" aria-haspopup="dialog" onClick={open}>
				{messages.devPanel}
			</Button>
			<dialog
				ref={dialog}
				aria-labelledby={headingId}
				onClose={() => openings.start()}
				className="m-auto max-h-[90vh] w-[min(48rem,95vw)] overflow-y-auto rounded-lg border bg-background p-4 text-foreground text-sm shadow-lg backdrop:bg-black/40"
			>
				<h2 id={headingId} className="mb-3 font-semibold">
					{messages.devPanel}
				</h2>
				<div role="status" aria-busy={state.kind === "loading"}>
					<DevPanelView state={state} />
				</div>
				<Button
					className="mt-3"
					variant="ghost"
					onClick={() => dialog.current?.close()}
				>
					{messages.closeDevPanel}
				</Button>
			</dialog>
		</>
	);
}

export function DevPanelView({ state }: { readonly state: DevPanelState }) {
	const messages = useMessages(SHELL_MESSAGES);
	switch (state.kind) {
		case "loading":
			return <p>{messages.devPanelLoading}</p>;
		case "failed":
			return <p>{messages.devPanelLoadFailed}</p>;
		case "shown":
			return state.plugins.length === 0 ? (
				<p>{messages.devPanelNoPlugins}</p>
			) : (
				<div className="grid gap-4">
					{state.plugins.map((plugin) => (
						<PluginSection
							key={plugin.plugin}
							plugin={plugin}
							messages={messages}
						/>
					))}
				</div>
			);
	}
}

function PluginSection({
	plugin,
	messages,
}: {
	readonly plugin: DevPanelPlugin;
	readonly messages: ShellMessages;
}) {
	const headingId = useId();
	return (
		<section aria-labelledby={headingId}>
			<h3 id={headingId} className="font-semibold">
				{plugin.plugin}
			</h3>
			<Registrations
				heading={messages.devPanelViews}
				messages={messages}
				items={plugin.views.map(({ name, title }) => ({
					key: name,
					content: filled(messages.devPanelTitled, { name, title }),
				}))}
			/>
			<Registrations
				heading={messages.devPanelCommands}
				messages={messages}
				items={plugin.commands.map(({ name, title }) => ({
					key: name,
					content: filled(messages.devPanelTitled, { name, title }),
				}))}
			/>
			<Registrations
				heading={messages.devPanelOperations}
				messages={messages}
				items={plugin.operations.map(({ name, kind }) => ({
					key: name,
					content: filled(messages.devPanelOperation, { name, kind }),
				}))}
			/>
			<Registrations
				heading={messages.devPanelExtensionPoints}
				messages={messages}
				items={plugin.extensionPoints.map(({ name, contributions }) => ({
					key: name,
					content: (
						<>
							<span className="font-mono">{name}</span>{" "}
							<span>
								{contributions.length === 0
									? messages.devPanelNoContributions
									: filled(messages.devPanelContributions, {
											plugins: contributions
												.map((contribution) => contribution.plugin)
												.join(", "),
										})}
							</span>
						</>
					),
				}))}
			/>
			<Registrations
				heading={messages.devPanelEvents}
				messages={messages}
				items={plugin.events.map(({ name, version }) => ({
					key: name,
					content: filled(messages.devPanelEvent, {
						name,
						version: String(version),
					}),
				}))}
			/>
			<Registrations
				heading={messages.devPanelSubscriptions}
				messages={messages}
				items={plugin.subscriptions.map(({ event }) => ({
					key: event,
					content: event,
				}))}
			/>
			<Registrations
				heading={messages.devPanelOverrides}
				messages={messages}
				items={plugin.overrides.map(
					({ kind, target, replacement, isApproved }) => ({
						key: `${kind} ${target}`,
						content: filled(
							isApproved
								? messages.devPanelApprovedOverride
								: messages.devPanelPendingOverride,
							{ kind, target, replacement },
						),
					}),
				)}
			/>
		</section>
	);
}

type Registration = { readonly key: string; readonly content: ReactNode };

function Registrations({
	heading,
	items,
	messages,
}: {
	readonly heading: string;
	readonly items: readonly Registration[];
	readonly messages: ShellMessages;
}) {
	return (
		<>
			<h4 className="mt-2 font-medium">{heading}</h4>
			{items.length === 0 ? (
				<p>{messages.devPanelNone}</p>
			) : (
				<ul className="grid gap-1">
					{items.map(({ key, content }) => (
						<li key={key}>{content}</li>
					))}
				</ul>
			)}
		</>
	);
}

function filled(
	text: string,
	values: Readonly<Record<string, string>>,
): string {
	return text.replaceAll(/\{(\w+)\}/g, (placeholder, name: string) =>
		Object.hasOwn(values, name) ? (values[name] ?? placeholder) : placeholder,
	);
}
