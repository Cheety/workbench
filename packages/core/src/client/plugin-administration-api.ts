import { z } from "zod";
import { AUDITED_PLUGIN_DATA } from "../audit-subject.ts";
import {
	callOperation,
	instanceOperationPath,
	type Session,
} from "./session.ts";

export const installedPluginsSchema = z.object({
	isRestartPending: z.boolean(),
	plugins: z.array(
		z.object({
			plugin: z.string(),
			publisher: z.string(),
			name: z.string(),
			version: z.string(),
			isMarkedActive: z.boolean(),
			isLoaded: z.boolean(),
			isRestartPending: z.boolean(),
			loadFailure: z.object({ reason: z.string() }).nullable(),
			hasNoMoreUpdates: z.boolean(),
			availableUpdate: z
				.object({ version: z.string(), digest: z.string() })
				.nullable(),
			downgrades: z.array(
				z.object({ version: z.string(), takenAt: z.string() }),
			),
		}),
	),
});

export type InstalledPlugins = z.infer<typeof installedPluginsSchema>;

export type InstalledPlugin = InstalledPlugins["plugins"][number];

export const activatedPluginSchema = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	source: z.object({ publisher: z.string(), url: z.string() }).nullable(),
	isMarkedActive: z.boolean(),
	isRestartPending: z.boolean(),
	optionalDependencies: z.array(
		z.object({
			plugin: z.string(),
			range: z.string(),
			state: z.enum([
				"active",
				"inactive",
				"not_installed",
				"version_mismatch",
			]),
		}),
	),
});

export type ActivatedPlugin = z.infer<typeof activatedPluginSchema>;

export type OptionalDependency =
	ActivatedPlugin["optionalDependencies"][number];

export const sourcesSchema = z.object({
	sources: z.array(
		z.object({
			publisher: z.string(),
			url: z.string(),
			hasToken: z.boolean(),
			plugins: z.array(
				z.object({
					plugin: z.string(),
					publisher: z.string(),
					name: z.string(),
					version: z.string(),
					description: z.string().nullable(),
					requires: z.record(z.string(), z.string()),
					optional: z.record(z.string(), z.string()),
					digest: z.string().nullable(),
				}),
			),
		}),
	),
});

export type Source = z.infer<typeof sourcesSchema>["sources"][number];

export type AvailablePlugin = Source["plugins"][number];

export const sourceSummarySchema = z.object({
	publisher: z.string(),
	url: z.string(),
});

export type SourceSummary = z.infer<typeof sourceSummarySchema>;

export const installedFromSourceSchema = z.object({
	plugin: z.string(),
	missingRequirements: z.array(
		z.object({ plugin: z.string(), range: z.string() }),
	),
});

export type InstalledFromSource = z.infer<typeof installedFromSourceSchema>;

export const uninstallationPreviewSchema = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	foreignLinks: z.number(),
	requiredBy: z.array(z.string()),
});

export type UninstallationPreview = z.infer<typeof uninstallationPreviewSchema>;

export type DataChoice = "keep" | "delete";

export const uninstalledSchema = z.object({
	plugin: z.string(),
	data: z.enum(AUDITED_PLUGIN_DATA),
});

export type Uninstalled = z.infer<typeof uninstalledSchema>;

export const updatesCheckSchema = z.object({
	sources: z.array(
		z.object({
			publisher: z.string(),
			url: z.string(),
			failure: z.object({ code: z.string(), detail: z.string() }).nullable(),
		}),
	),
	updates: z.array(
		z.object({
			plugin: z.string(),
			installedVersion: z.string(),
			version: z.string(),
			digest: z.string(),
		}),
	),
});

export type UpdatesCheck = z.infer<typeof updatesCheckSchema>;

export const updatedPluginSchema = z.object({
	plugin: z.string(),
	version: z.string(),
	replacedVersion: z.string(),
	missingRequirements: z.array(
		z.object({ plugin: z.string(), range: z.string() }),
	),
});

export type UpdatedPlugin = z.infer<typeof updatedPluginSchema>;

export type OfferedUpdate = InstalledPlugin & {
	readonly availableUpdate: NonNullable<InstalledPlugin["availableUpdate"]>;
};

export const downgradedPluginSchema = z.object({
	plugin: z.string(),
	version: z.string(),
	replacedVersion: z.string(),
});

export type DowngradedPlugin = z.infer<typeof downgradedPluginSchema>;

export type OfferedDowngrade = InstalledPlugin & {
	readonly downgrade: InstalledPlugin["downgrades"][number];
};

export const PLUGIN_REQUIRED = "core.plugin_required";

export async function listInstalledPlugins(
	session: Session,
): Promise<InstalledPlugins> {
	return installedPluginsSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.listInstalledPlugins"),
			{},
		),
	);
}

export async function activatePlugin(
	session: Session,
	plugin: string,
): Promise<ActivatedPlugin> {
	return activatedPluginSchema.parse(
		await callOperation(session, instanceOperationPath("core.activatePlugin"), {
			plugin,
		}),
	);
}

export async function deactivatePlugin(
	session: Session,
	plugin: string,
): Promise<void> {
	await callOperation(session, instanceOperationPath("core.deactivatePlugin"), {
		plugin,
	});
}

export async function restartInstance(session: Session): Promise<void> {
	await callOperation(
		session,
		instanceOperationPath("core.restartInstance"),
		{},
	);
}

export async function listSources(
	session: Session,
): Promise<readonly Source[]> {
	return sourcesSchema.parse(
		await callOperation(session, instanceOperationPath("core.listSources"), {}),
	).sources;
}

export async function addSource(
	session: Session,
	url: string,
): Promise<SourceSummary> {
	return sourceSummarySchema.parse(
		await callOperation(session, instanceOperationPath("core.addSource"), {
			url,
		}),
	);
}

/** Adds a source that answers only with `token`; the instance keeps it as a secret. */
export async function addPrivateSource(
	session: Session,
	url: string,
	token: string,
): Promise<SourceSummary> {
	return sourceSummarySchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.addPrivateSource"),
			{ url, token },
		),
	);
}

/** Replaces the token of the source of `publisher`, or gives a public source one. */
export async function changeSourceToken(
	session: Session,
	publisher: string,
	token: string,
): Promise<SourceSummary> {
	return sourceSummarySchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.changeSourceToken"),
			{ publisher, token },
		),
	);
}

export async function changeSourceUrl(
	session: Session,
	publisher: string,
	url: string,
): Promise<void> {
	await callOperation(session, instanceOperationPath("core.changeSourceUrl"), {
		publisher,
		url,
	});
}

export async function removeSource(
	session: Session,
	publisher: string,
): Promise<void> {
	await callOperation(session, instanceOperationPath("core.removeSource"), {
		publisher,
	});
}

export async function installPlugin(
	session: Session,
	{ plugin, version, digest }: AvailablePlugin & { readonly digest: string },
): Promise<InstalledFromSource> {
	return installedFromSourceSchema.parse(
		await callOperation(session, instanceOperationPath("core.installPlugin"), {
			plugin,
			version,
			digest,
			isFullAccessAcknowledged: true,
		}),
	);
}

export async function previewPluginUninstallation(
	session: Session,
	plugin: string,
): Promise<UninstallationPreview> {
	return uninstallationPreviewSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.previewPluginUninstallation"),
			{ plugin },
		),
	);
}

export async function uninstallPlugin(
	session: Session,
	plugin: string,
	data: DataChoice,
): Promise<Uninstalled> {
	return uninstalledSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.uninstallPlugin"),
			{
				plugin,
				data,
			},
		),
	);
}

export async function checkForUpdates(session: Session): Promise<UpdatesCheck> {
	return updatesCheckSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.checkForUpdates"),
			{},
		),
	);
}

export async function updatePlugin(
	session: Session,
	{ plugin, availableUpdate }: OfferedUpdate,
): Promise<UpdatedPlugin> {
	return updatedPluginSchema.parse(
		await callOperation(session, instanceOperationPath("core.updatePlugin"), {
			plugin,
			version: availableUpdate.version,
			digest: availableUpdate.digest,
			isFullAccessAcknowledged: true,
		}),
	);
}

export async function downgradePlugin(
	session: Session,
	{ plugin, downgrade }: OfferedDowngrade,
): Promise<DowngradedPlugin> {
	return downgradedPluginSchema.parse(
		await callOperation(
			session,
			instanceOperationPath("core.downgradePlugin"),
			{
				plugin,
				version: downgrade.version,
				isDataLossAcknowledged: true,
			},
		),
	);
}
