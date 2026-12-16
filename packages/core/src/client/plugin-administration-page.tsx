import type { Locale } from "@workbench/sdk/client";
import { Button, useLocale, useMessages } from "@workbench/ui";
import { type RefObject, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
	CoreProblemCode,
	downgradePluginErrors,
	installPluginErrors,
	uninstallPluginErrors,
	updatePluginErrors,
} from "../plugin-problems.ts";
import {
	ChangeSourceTokenDialog,
	type SourceTokenAnswer,
} from "./change-source-token-dialog.tsx";
import { DowngradePluginDialog } from "./downgrade-plugin-dialog.tsx";
import {
	InstallPluginDialog,
	type OfferedPlugin,
} from "./install-plugin-dialog.tsx";
import {
	filled,
	pluralForm,
	SHELL_MESSAGES,
	type ShellMessages,
} from "./messages.ts";
import { OptionalDependenciesNotice } from "./optional-dependencies-notice.tsx";
import {
	type ActivatedPlugin,
	activatePlugin,
	addPrivateSource,
	addSource,
	changeSourceToken,
	changeSourceUrl,
	checkForUpdates,
	type DataChoice,
	type DowngradedPlugin,
	deactivatePlugin,
	downgradePlugin,
	type InstalledFromSource,
	type InstalledPlugin,
	installPlugin,
	type OfferedDowngrade,
	type OfferedUpdate,
	PLUGIN_REQUIRED,
	previewPluginUninstallation,
	removeSource,
	restartInstance,
	type Source,
	type SourceSummary,
	type UninstallationPreview,
	type Uninstalled,
	type UpdatedPlugin,
	type UpdatesCheck,
	uninstallPlugin,
	updatePlugin,
} from "./plugin-administration-api.ts";
import { type ListingState, usePluginListing } from "./plugin-listing.ts";
import {
	NO_SOURCES_NOTICE,
	PluginSourcesSection,
	type SourcesNotice,
	SourcesSkeleton,
} from "./plugin-sources-section.tsx";
import type { RealtimeChannels } from "./realtime-channels.ts";
import {
	reportDefect,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";
import { SOURCE_FETCH_PROBLEMS } from "./source-problems.ts";
import { UninstallPluginDialog } from "./uninstall-plugin-dialog.tsx";
import { UpdatePluginDialog } from "./update-plugin-dialog.tsx";

type ActionNotice =
	| { readonly kind: "none" }
	| { readonly kind: "activated"; readonly activated: ActivatedPlugin }
	| { readonly kind: "plugin_required"; readonly plugin: string }
	| { readonly kind: "change_failed"; readonly plugin: string }
	| { readonly kind: "restarting" }
	| { readonly kind: "restart_failed" }
	| { readonly kind: "installed"; readonly installed: InstalledFromSource }
	| { readonly kind: "install_failed"; readonly problemCode: string | null }
	| { readonly kind: "uninstalled"; readonly uninstalled: Uninstalled }
	| { readonly kind: "uninstall_failed"; readonly problemCode: string | null }
	| { readonly kind: "checking_updates" }
	| { readonly kind: "updates_checked"; readonly check: UpdatesCheck }
	| { readonly kind: "updates_check_failed" }
	| { readonly kind: "updated"; readonly updated: UpdatedPlugin }
	| { readonly kind: "update_failed"; readonly problemCode: string | null }
	| { readonly kind: "downgraded"; readonly downgraded: DowngradedPlugin }
	| {
			readonly kind: "downgrade_failed";
			readonly problemCode: string | null;
	  };

const CONFIRMED_ARTIFACT_PROBLEMS = {
	...SOURCE_FETCH_PROBLEMS,
	"core.plugin_offer_changed": "pluginOfferChanged",
	"core.plugin_not_offered": "pluginNotOffered",
	"core.plugin_requirements_unavailable": "pluginRequirementsUnavailable",
	"core.plugin_incompatible_workbench": "pluginIncompatibleWorkbench",
	"core.artifact_digest_mismatch": "artifactDigestMismatch",
	"core.artifact_too_large": "artifactTooLarge",
	"core.artifact_unsafe_path": "artifactUnsafePath",
	"core.artifact_catalog_invalid": "artifactCatalogInvalid",
	"core.artifact_name_mismatch": "artifactNameMismatch",
	"core.artifact_version_mismatch": "artifactVersionMismatch",
	"core.artifact_invalid": "artifactInvalid",
	"core.artifact_timed_out": "artifactTimedOut",
	"core.artifact_server_error": "artifactServerError",
	"core.artifact_not_served": "artifactNotServed",
	"core.artifact_unreachable": "artifactUnreachable",
} as const satisfies Readonly<Record<string, keyof ShellMessages>>;

const INSTALL_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof installPluginErrors>, keyof ShellMessages>
> = {
	...CONFIRMED_ARTIFACT_PROBLEMS,
	"core.plugin_already_installed": "pluginAlreadyInstalled",
};

const UPDATE_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof updatePluginErrors>, keyof ShellMessages>
> = {
	...CONFIRMED_ARTIFACT_PROBLEMS,
	"core.source_publisher_changed": "sourcePublisherChanged",
	"core.plugin_not_installed": "pluginNoLongerInstalled",
	"core.plugin_update_not_newer": "pluginUpdateNotNewer",
	"core.plugin_installation_changed": "pluginInstallationChanged",
	[PLUGIN_REQUIRED]: "pluginStillRequired",
};

const DOWNGRADE_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof downgradePluginErrors>, keyof ShellMessages>
> = {
	"core.plugin_not_installed": "pluginNoLongerInstalled",
	"core.plugin_downgrade_not_older": "pluginDowngradeNotOlder",
	"core.plugin_snapshot_not_found": "pluginSnapshotNotFound",
	"core.plugin_data_deletion_pending": "pluginDataDeletionPending",
	"core.plugin_snapshot_not_restorable": "pluginSnapshotNotRestorable",
	"core.plugin_snapshot_restore_blocked": "pluginSnapshotRestoreBlocked",
	"core.plugin_incompatible_workbench": "pluginIncompatibleWorkbench",
	[PLUGIN_REQUIRED]: "pluginStillRequired",
};

const UNINSTALL_PROBLEMS: Readonly<
	Record<CoreProblemCode<typeof uninstallPluginErrors>, keyof ShellMessages>
> = {
	[PLUGIN_REQUIRED]: "pluginStillRequired",
	"core.plugin_not_installed": "pluginNoLongerInstalled",
};

const UNINSTALLED: Readonly<Record<Uninstalled["data"], keyof ShellMessages>> =
	{
		kept: "pluginUninstalledKeepingData",
		deleted: "pluginUninstalledDeletingData",
	};

export type PluginAdministrationPageProps = {
	readonly session: Session;
	readonly channels: Pick<RealtimeChannels, "watchReconnects">;
};

export function PluginAdministrationPage({
	session,
	channels,
}: PluginAdministrationPageProps) {
	const locale = useLocale();
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	const [notice, setNotice] = useState<ActionNotice>({ kind: "none" });
	const [sourcesNotice, setSourcesNotice] =
		useState<SourcesNotice>(NO_SOURCES_NOTICE);
	// A source being added keeps saying so until its own answer arrives.
	const clearSourcesNotice = () =>
		setSourcesNotice((shown) =>
			shown.kind === "adding" ? shown : NO_SOURCES_NOTICE,
		);
	const { listing, list } = usePluginListing(session, channels, () => {
		setNotice({ kind: "none" });
		clearSourcesNotice();
	});
	const installDialog = useRef<HTMLDialogElement>(null);
	const [confirming, setConfirming] = useState<OfferedPlugin | null>(null);
	const uninstallDialog = useRef<HTMLDialogElement>(null);
	const [previewed, setPreviewed] = useState<UninstallationPreview | null>(
		null,
	);
	const updateDialog = useRef<HTMLDialogElement>(null);
	const [confirmingUpdate, setConfirmingUpdate] =
		useState<OfferedUpdate | null>(null);
	const downgradeDialog = useRef<HTMLDialogElement>(null);
	const [confirmingDowngrade, setConfirmingDowngrade] =
		useState<OfferedDowngrade | null>(null);
	const tokenDialog = useRef<HTMLDialogElement>(null);
	const [changingToken, setChangingToken] = useState<Source | null>(null);

	const change = ({ plugin, isMarkedActive }: InstalledPlugin) => {
		setNotice({ kind: "none" });
		const failed = (error: unknown) => {
			reportDefect(error, reportError);
			setNotice(
				isPluginRequired(error)
					? { kind: "plugin_required", plugin }
					: { kind: "change_failed", plugin },
			);
		};
		if (isMarkedActive) {
			deactivatePlugin(session, plugin).then(list, failed);
			return;
		}
		activatePlugin(session, plugin).then((activated) => {
			setNotice({ kind: "activated", activated });
			list();
		}, failed);
	};

	const changeSources = (run: () => Promise<void>) => {
		clearSourcesNotice();
		run().then(list, (error: unknown) => {
			reportDefect(error, reportError);
			setSourcesNotice({
				kind: "change_failed",
				problemCode: problemCodeOf(error),
			});
		});
	};

	// The token stays in this closure and the request; no state or notice
	// holds it, so it cannot show up again in the page.
	const addSourceWith = (url: string, token: string | null) => {
		const access = token === null ? "public" : "private";
		const adding: Promise<SourceSummary> =
			token === null
				? addSource(session, url)
				: addPrivateSource(session, url, token);
		const pending: SourcesNotice = { kind: "adding", access };
		// The outcome of a change of the sources made meanwhile is not replaced
		// by the answer of the slower fetch of a new source.
		const answer = (answered: SourcesNotice) =>
			setSourcesNotice((shown) =>
				shown === pending || shown.kind === "none" ? answered : shown,
			);
		setSourcesNotice(pending);
		return adding.then(
			({ publisher }) => {
				answer({ kind: "added", publisher, access });
				list();
				return true;
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				answer({
					kind: "add_failed",
					problemCode: problemCodeOf(error),
					access,
				});
				return false;
			},
		);
	};

	const confirmTokenChange = (source: Source) => {
		clearSourcesNotice();
		showModalWith(tokenDialog, () => setChangingToken(source));
	};

	const changeToken = (
		publisher: string,
		token: string,
	): Promise<SourceTokenAnswer> =>
		changeSourceToken(session, publisher, token).then(
			() => {
				setSourcesNotice({ kind: "token_changed", publisher });
				list();
				return { kind: "changed" };
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				return { kind: "failed", problemCode: problemCodeOf(error) };
			},
		);

	const confirmInstallation = (plugin: OfferedPlugin) => {
		setNotice({ kind: "none" });
		showModalWith(installDialog, () => setConfirming(plugin));
	};

	const install = (plugin: OfferedPlugin) => {
		installPlugin(session, plugin).then(
			(installed) => {
				setNotice({ kind: "installed", installed });
				list();
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({
					kind: "install_failed",
					problemCode: problemCodeOf(error),
				});
			},
		);
	};

	const confirmUninstallation = ({ plugin }: InstalledPlugin) => {
		setNotice({ kind: "none" });
		previewPluginUninstallation(session, plugin).then(
			(preview) => showModalWith(uninstallDialog, () => setPreviewed(preview)),
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({
					kind: "uninstall_failed",
					problemCode: problemCodeOf(error),
				});
			},
		);
	};

	const uninstall = (plugin: string, data: DataChoice) => {
		uninstallPlugin(session, plugin, data).then(
			(uninstalled) => {
				setNotice({ kind: "uninstalled", uninstalled });
				list();
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({
					kind: "uninstall_failed",
					problemCode: problemCodeOf(error),
				});
			},
		);
	};

	const checkUpdates = () => {
		const checking: ActionNotice = { kind: "checking_updates" };
		// A check takes as long as its sources; the outcome of an action started
		// meanwhile, or of a later check, is not replaced by its answer.
		const answer = (answered: ActionNotice) =>
			setNotice((shown) =>
				shown === checking || shown.kind === "none" ? answered : shown,
			);
		setNotice(checking);
		checkForUpdates(session).then(
			(check) => {
				answer({ kind: "updates_checked", check });
				list();
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				answer({ kind: "updates_check_failed" });
			},
		);
	};

	const confirmUpdate = (update: OfferedUpdate) => {
		setNotice({ kind: "none" });
		showModalWith(updateDialog, () => setConfirmingUpdate(update));
	};

	const update = (offered: OfferedUpdate) => {
		updatePlugin(session, offered).then(
			(updated) => {
				setNotice({ kind: "updated", updated });
				list();
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({ kind: "update_failed", problemCode: problemCodeOf(error) });
			},
		);
	};

	const confirmDowngrade = (downgrade: OfferedDowngrade) => {
		setNotice({ kind: "none" });
		showModalWith(downgradeDialog, () => setConfirmingDowngrade(downgrade));
	};

	const downgrade = (offered: OfferedDowngrade) => {
		downgradePlugin(session, offered).then(
			(downgraded) => {
				setNotice({ kind: "downgraded", downgraded });
				list();
			},
			(error: unknown) => {
				reportDefect(error, reportError);
				setNotice({
					kind: "downgrade_failed",
					problemCode: problemCodeOf(error),
				});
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
				{notice.kind === "none" ? null : (
					<p>{noticeText(notice, messages, locale)}</p>
				)}
				{notice.kind === "activated" ? (
					<OptionalDependenciesNotice
						plugin={notice.activated.plugin}
						optionalDependencies={notice.activated.optionalDependencies}
						messages={messages}
					/>
				) : null}
			</div>
			{listing.kind === "shown" ? (
				<InstalledPluginsTable
					plugins={listing.installed.plugins}
					messages={messages}
					onChange={change}
					onUninstall={confirmUninstallation}
					onUpdate={confirmUpdate}
					onDowngrade={confirmDowngrade}
				/>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button onClick={restart}>{messages.restartInstance}</Button>
				<Button variant="outline" onClick={checkUpdates}>
					{messages.checkForUpdates}
				</Button>
			</div>
			{listing.kind === "loading" ? <SourcesSkeleton /> : null}
			{listing.kind === "shown" ? (
				<PluginSourcesSection
					sources={listing.sources}
					installedPlugins={
						new Set(listing.installed.plugins.map(({ plugin }) => plugin))
					}
					messages={messages}
					notice={sourcesNotice}
					onAdd={addSourceWith}
					onInstall={confirmInstallation}
					onChangeUrl={(publisher, url) =>
						changeSources(() => changeSourceUrl(session, publisher, url))
					}
					onChangeToken={confirmTokenChange}
					onRemove={(publisher) =>
						changeSources(() => removeSource(session, publisher))
					}
				/>
			) : null}
			<InstallPluginDialog
				dialog={installDialog}
				plugin={confirming}
				messages={messages}
				onConfirm={install}
			/>
			<UninstallPluginDialog
				dialog={uninstallDialog}
				preview={previewed}
				messages={messages}
				onConfirm={uninstall}
			/>
			<UpdatePluginDialog
				dialog={updateDialog}
				update={confirmingUpdate}
				messages={messages}
				onConfirm={update}
			/>
			<DowngradePluginDialog
				dialog={downgradeDialog}
				downgrade={confirmingDowngrade}
				messages={messages}
				onConfirm={downgrade}
			/>
			<ChangeSourceTokenDialog
				dialog={tokenDialog}
				source={changingToken}
				messages={messages}
				onConfirm={changeToken}
			/>
		</main>
	);
}

/**
 * Renders the state a dialog shows before opening it, so `showModal()` finds
 * and focuses its final content instead of the previous one.
 */
function showModalWith(
	dialog: RefObject<HTMLDialogElement | null>,
	show: () => void,
): void {
	flushSync(show);
	dialog.current?.showModal();
}

function InstalledPluginsTable({
	plugins,
	messages,
	onChange,
	onUninstall,
	onUpdate,
	onDowngrade,
}: {
	readonly plugins: readonly InstalledPlugin[];
	readonly messages: ShellMessages;
	readonly onChange: (plugin: InstalledPlugin) => void;
	readonly onUninstall: (plugin: InstalledPlugin) => void;
	readonly onUpdate: (update: OfferedUpdate) => void;
	readonly onDowngrade: (downgrade: OfferedDowngrade) => void;
}) {
	return (
		<div className="max-w-full overflow-x-auto">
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
								<UpdateCell
									plugin={plugin}
									messages={messages}
									onUpdate={onUpdate}
								/>
								<DowngradeButtons
									plugin={plugin}
									messages={messages}
									onDowngrade={onDowngrade}
								/>
							</td>
							<td className="py-1">
								<div className="flex flex-wrap gap-2">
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
									<Button
										variant="outline"
										size="sm"
										aria-label={filled(messages.uninstallPluginNamed, {
											plugin: plugin.plugin,
										})}
										onClick={() => onUninstall(plugin)}
									>
										{messages.uninstallPlugin}
									</Button>
								</div>
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function DowngradeButtons({
	plugin,
	messages,
	onDowngrade,
}: {
	readonly plugin: InstalledPlugin;
	readonly messages: ShellMessages;
	readonly onDowngrade: (downgrade: OfferedDowngrade) => void;
}) {
	if (plugin.downgrades.length === 0) return null;
	return (
		<div className="mt-1 flex flex-wrap gap-2">
			{plugin.downgrades.map((downgrade) => (
				<Button
					key={downgrade.version}
					variant="outline"
					size="sm"
					aria-label={filled(messages.downgradePluginNamed, {
						plugin: plugin.plugin,
						version: downgrade.version,
					})}
					onClick={() => onDowngrade({ ...plugin, downgrade })}
				>
					{filled(messages.pluginDowngradeTo, { version: downgrade.version })}
				</Button>
			))}
		</div>
	);
}

function UpdateCell({
	plugin,
	messages,
	onUpdate,
}: {
	readonly plugin: InstalledPlugin;
	readonly messages: ShellMessages;
	readonly onUpdate: (update: OfferedUpdate) => void;
}) {
	const { availableUpdate } = plugin;
	if (availableUpdate === null)
		return plugin.hasNoMoreUpdates ? messages.pluginHasNoMoreUpdates : null;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<span>
				{filled(messages.pluginUpdateAvailable, {
					version: availableUpdate.version,
				})}
			</span>
			<Button
				variant="outline"
				size="sm"
				aria-label={filled(messages.updatePluginNamed, {
					plugin: plugin.plugin,
					version: availableUpdate.version,
				})}
				onClick={() => onUpdate({ ...plugin, availableUpdate })}
			>
				{messages.updatePlugin}
			</Button>
		</div>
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

export function noticeText(
	notice: Exclude<ActionNotice, { readonly kind: "none" }>,
	messages: ShellMessages,
	locale: Locale,
): string {
	switch (notice.kind) {
		case "activated":
			return activatedText(notice.activated, messages);
		case "plugin_required":
			return filled(messages.pluginRequired, { plugin: notice.plugin });
		case "change_failed":
			return filled(messages.pluginChangeFailed, { plugin: notice.plugin });
		case "restarting":
			return messages.instanceRestarting;
		case "restart_failed":
			return messages.instanceRestartFailed;
		case "installed":
			return installedText(notice.installed, messages);
		case "install_failed":
			return problemText(
				INSTALL_PROBLEMS,
				notice.problemCode,
				"pluginInstallFailed",
				messages,
			);
		case "uninstalled":
			return filled(messages[UNINSTALLED[notice.uninstalled.data]], {
				plugin: notice.uninstalled.plugin,
			});
		case "uninstall_failed":
			return problemText(
				UNINSTALL_PROBLEMS,
				notice.problemCode,
				"pluginUninstallFailed",
				messages,
			);
		case "checking_updates":
			return messages.updatesChecking;
		case "updates_checked":
			return updatesCheckedText(notice.check, messages, locale);
		case "updates_check_failed":
			return messages.updatesCheckFailed;
		case "updated":
			return updatedText(notice.updated, messages);
		case "update_failed":
			return problemText(
				UPDATE_PROBLEMS,
				notice.problemCode,
				"pluginUpdateFailed",
				messages,
			);
		case "downgraded":
			return filled(messages.pluginDowngraded, notice.downgraded);
		case "downgrade_failed":
			return problemText(
				DOWNGRADE_PROBLEMS,
				notice.problemCode,
				"pluginDowngradeFailed",
				messages,
			);
	}
}

function problemText(
	problems: Readonly<Record<string, keyof ShellMessages>>,
	problemCode: string | null,
	fallback: keyof ShellMessages,
	messages: ShellMessages,
): string {
	return messages[
		(problemCode === null ? undefined : problems[problemCode]) ?? fallback
	];
}

function installedText(
	{ plugin, missingRequirements }: InstalledFromSource,
	messages: ShellMessages,
): string {
	if (missingRequirements.length === 0)
		return filled(messages.pluginInstalled, { plugin });
	return filled(messages.pluginInstalledMissingRequirements, {
		plugin,
		requirements: missingRequirements
			.map((required) => `${required.plugin} ${required.range}`)
			.join(", "),
	});
}

function activatedText(
	{ plugin, isRestartPending }: ActivatedPlugin,
	messages: ShellMessages,
): string {
	return filled(
		isRestartPending
			? messages.pluginActivated
			: messages.pluginActivatedNoRestartPending,
		{ plugin },
	);
}

export function updatesCheckedText(
	{ sources, updates }: UpdatesCheck,
	messages: ShellMessages,
	locale: Locale,
): string {
	const count = String(updates.length);
	const unchecked = sources
		.filter(({ failure }) => failure !== null)
		.map(({ publisher }) => publisher);
	if (unchecked.length === 0)
		return filled(
			pluralForm(updates.length, locale, {
				one: messages.updatesCheckedOne,
				other: messages.updatesCheckedOther,
			}),
			{ count },
		);
	return filled(
		pluralForm(updates.length, locale, {
			one: messages.updatesCheckedWithFailuresOne,
			other: messages.updatesCheckedWithFailuresOther,
		}),
		{ count, publishers: unchecked.join(", ") },
	);
}

function updatedText(
	{ plugin, version, replacedVersion, missingRequirements }: UpdatedPlugin,
	messages: ShellMessages,
): string {
	if (missingRequirements.length === 0)
		return filled(messages.pluginUpdated, { plugin, version, replacedVersion });
	return filled(messages.pluginUpdatedMissingRequirements, {
		plugin,
		version,
		replacedVersion,
		requirements: missingRequirements
			.map((required) => `${required.plugin} ${required.range}`)
			.join(", "),
	});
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
