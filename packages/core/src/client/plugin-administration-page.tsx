import { Button, useMessages } from "@workbench/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { latestRequest } from "./latest-request.ts";
import { filled, SHELL_MESSAGES, type ShellMessages } from "./messages.ts";
import {
	activatePlugin,
	addSource,
	changeSourceUrl,
	deactivatePlugin,
	type InstalledPlugin,
	type InstalledPlugins,
	listInstalledPlugins,
	listSources,
	PLUGIN_REQUIRED,
	removeSource,
	restartInstance,
	type Source,
} from "./plugin-administration-api.ts";
import { PluginSourcesSection } from "./plugin-sources-section.tsx";
import type { RealtimeChannels } from "./realtime-channels.ts";
import {
	reportDefect,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";

type ListingState =
	| { readonly kind: "loading" }
	| { readonly kind: "failed" }
	| {
			readonly kind: "shown";
			readonly installed: InstalledPlugins;
			readonly sources: readonly Source[];
	  };

type ActionNotice =
	| { readonly kind: "none" }
	| { readonly kind: "plugin_required"; readonly plugin: string }
	| { readonly kind: "change_failed"; readonly plugin: string }
	| { readonly kind: "restarting" }
	| { readonly kind: "restart_failed" }
	| { readonly kind: "source_failed"; readonly problemCode: string | null };

const SOURCE_PROBLEMS: Readonly<Record<string, keyof ShellMessages>> = {
	"core.source_publisher_taken": "sourcePublisherTaken",
	"core.source_publisher_reserved": "sourcePublisherReserved",
	"core.source_publisher_changed": "sourcePublisherChanged",
	"core.source_timed_out": "sourceTimedOut",
	"core.source_server_error": "sourceServerError",
	"core.source_too_large": "sourceTooLarge",
	"core.source_not_served": "sourceNotServed",
	"core.source_invalid": "sourceInvalid",
	"core.source_unreachable": "sourceUnreachable",
	"core.source_not_found": "sourceNotFound",
};

export type PluginAdministrationPageProps = {
	readonly session: Session;
	readonly channels: Pick<RealtimeChannels, "watchReconnects">;
};

export function PluginAdministrationPage({
	session,
	channels,
}: PluginAdministrationPageProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	const [listing, setListing] = useState<ListingState>({ kind: "loading" });
	const [notice, setNotice] = useState<ActionNotice>({ kind: "none" });
	const listings = useMemo(latestRequest, []);

	const list = useCallback(() => {
		const isLatest = listings.start();
		Promise.all([listInstalledPlugins(session), listSources(session)]).then(
			([installed, sources]) => {
				if (isLatest()) setListing({ kind: "shown", installed, sources });
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				if (isLatest()) setListing({ kind: "failed" });
			},
		);
	}, [session, listings]);

	useEffect(() => {
		list();
		return channels.watchReconnects(() => {
			setNotice({ kind: "none" });
			list();
		});
	}, [list, channels]);

	const change = ({ plugin, isMarkedActive }: InstalledPlugin) => {
		setNotice({ kind: "none" });
		const mark = isMarkedActive ? deactivatePlugin : activatePlugin;
		mark(session, plugin).then(list, (error: unknown) => {
			reportDefect(error, reportError);
			setNotice(
				isPluginRequired(error)
					? { kind: "plugin_required", plugin }
					: { kind: "change_failed", plugin },
			);
		});
	};

	const changeSources = (run: () => Promise<void>): Promise<boolean> => {
		setNotice({ kind: "none" });
		return run().then(
			() => {
				list();
				return true;
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({ kind: "source_failed", problemCode: problemCodeOf(error) });
				return false;
			},
		);
	};

	const restart = () => {
		setNotice({ kind: "restarting" });
		restartInstance(session).catch((error: unknown) => {
			reportDefect(error, reportError);
			setNotice({ kind: "restart_failed" });
		});
	};

	return (
		<main
			aria-labelledby={headingId}
			className="mx-auto grid max-w-4xl gap-4 p-4 text-sm"
		>
			<h1 id={headingId} className="font-semibold text-lg">
				{messages.pluginAdministration}
			</h1>
			<p>
				<a href="/" className="underline">
					{messages.backToWorkbench}
				</a>
			</p>
			<p>{messages.pluginsTakeEffectAfterRestart}</p>
			<div role="status" aria-busy={listing.kind === "loading"}>
				<p>{listingText(listing, messages)}</p>
				{notice.kind === "none" ? null : <p>{noticeText(notice, messages)}</p>}
			</div>
			{listing.kind === "shown" ? (
				<InstalledPluginsTable
					plugins={listing.installed.plugins}
					messages={messages}
					onChange={change}
				/>
			) : null}
			<div>
				<Button onClick={restart}>{messages.restartInstance}</Button>
			</div>
			{listing.kind === "shown" ? (
				<PluginSourcesSection
					sources={listing.sources}
					messages={messages}
					onAdd={(url) => changeSources(() => addSource(session, url))}
					onChangeUrl={(publisher, url) =>
						void changeSources(() => changeSourceUrl(session, publisher, url))
					}
					onRemove={(publisher) =>
						void changeSources(() => removeSource(session, publisher))
					}
				/>
			) : null}
		</main>
	);
}

function InstalledPluginsTable({
	plugins,
	messages,
	onChange,
}: {
	readonly plugins: readonly InstalledPlugin[];
	readonly messages: ShellMessages;
	readonly onChange: (plugin: InstalledPlugin) => void;
}) {
	return (
		<table className="w-full border-collapse text-left">
			<caption className="mb-2 text-left font-semibold">
				{messages.installedPlugins}
			</caption>
			<thead>
				<tr className="border-b">
					<th scope="col" className="py-1 pr-4">
						{messages.pluginPublisher}
					</th>
					<th scope="col" className="py-1 pr-4">
						{messages.pluginName}
					</th>
					<th scope="col" className="py-1 pr-4">
						{messages.pluginVersion}
					</th>
					<th scope="col" className="py-1 pr-4">
						{messages.pluginState}
					</th>
					<th scope="col" className="py-1 pr-4">
						{messages.pluginUpdates}
					</th>
					<th scope="col" className="py-1">
						{messages.pluginAction}
					</th>
				</tr>
			</thead>
			<tbody>
				{plugins.map((plugin) => (
					<tr key={plugin.plugin} className="border-b">
						<td className="py-1 pr-4">{plugin.publisher}</td>
						<td className="py-1 pr-4">{plugin.name}</td>
						<td className="py-1 pr-4">{plugin.version}</td>
						<td className="py-1 pr-4">{stateText(plugin, messages)}</td>
						<td className="py-1 pr-4">
							{plugin.hasNoMoreUpdates ? messages.pluginHasNoMoreUpdates : null}
						</td>
						<td className="py-1">
							<Button
								variant="outline"
								size="sm"
								aria-label={filled(
									plugin.isMarkedActive
										? messages.deactivatePluginNamed
										: messages.activatePluginNamed,
									{ plugin: plugin.plugin },
								)}
								onClick={() => onChange(plugin)}
							>
								{plugin.isMarkedActive
									? messages.deactivatePlugin
									: messages.activatePlugin}
							</Button>
						</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

function isPluginRequired(error: unknown): boolean {
	return (
		error instanceof UnexpectedResponseError &&
		error.problemCode === PLUGIN_REQUIRED
	);
}

function problemCodeOf(error: unknown): string | null {
	return error instanceof UnexpectedResponseError ? error.problemCode : null;
}

function listingText(listing: ListingState, messages: ShellMessages): string {
	switch (listing.kind) {
		case "loading":
			return messages.pluginsLoading;
		case "failed":
			return messages.pluginsLoadFailed;
		case "shown":
			return listing.installed.isRestartPending
				? messages.pluginsRestartPending
				: messages.pluginsNoRestartPending;
	}
}

function noticeText(
	notice: Exclude<ActionNotice, { readonly kind: "none" }>,
	messages: ShellMessages,
): string {
	switch (notice.kind) {
		case "plugin_required":
			return filled(messages.pluginRequired, { plugin: notice.plugin });
		case "change_failed":
			return filled(messages.pluginChangeFailed, { plugin: notice.plugin });
		case "restarting":
			return messages.instanceRestarting;
		case "restart_failed":
			return messages.instanceRestartFailed;
		case "source_failed":
			return messages[
				(notice.problemCode === null
					? undefined
					: SOURCE_PROBLEMS[notice.problemCode]) ?? "sourceChangeFailed"
			];
	}
}

function stateText(
	{ isMarkedActive, isLoaded, loadFailure }: InstalledPlugin,
	messages: ShellMessages,
): string {
	if (isMarkedActive && loadFailure !== null) return messages.pluginLoadFailed;
	if (isMarkedActive)
		return isLoaded ? messages.pluginActive : messages.pluginActiveAfterRestart;
	return isLoaded
		? messages.pluginInactiveAfterRestart
		: messages.pluginInactive;
}
