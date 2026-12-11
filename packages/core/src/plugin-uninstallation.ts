import { OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import {
	AUDITED_PLUGIN_DATA,
	type AuditedSource,
	type AuditSubject,
	NO_AUDIT_SUBJECT,
} from "./audit-subject.ts";
import {
	findInstalledPluginSource,
	installedPluginSource,
} from "./installed-plugin-source.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	type AttemptedPlugins,
	activePluginsRequiring,
	pluginManage,
	pluginNotInstalled,
	wasAttempted,
} from "./plugin-administration.ts";
import {
	queuePluginDataDeletion,
	withdrawPluginDataDeletion,
} from "./plugin-data-deletions.ts";
import {
	isPluginId,
	ownedNamePrefix,
	type PluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import {
	previewPluginUninstallationErrors,
	uninstallPluginErrors,
} from "./plugin-problems.ts";
import { quote } from "./quote.ts";
import { notifyInstalledPluginsChanged } from "./started-plugins.ts";

const DATA_CHOICES = ["keep", "delete"] as const;

type DataChoice = (typeof DATA_CHOICES)[number];

const CHOSEN_DATA: Readonly<
	Record<DataChoice, (typeof AUDITED_PLUGIN_DATA)[number]>
> = { keep: "kept", delete: "deleted" };

const pluginInput = z
	.string()
	.refine(isPluginId, "Not a plugin ID such as workbench/reference");

const requestedUninstallation = z.object({
	plugin: pluginInput,
	data: z.enum(DATA_CHOICES),
});

type RequestedUninstallation = z.infer<typeof requestedUninstallation>;

export const uninstalledPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	source: installedPluginSource,
	data: z.enum(AUDITED_PLUGIN_DATA),
	isRestartPending: z.boolean(),
});

export const uninstallationPreview = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	foreignLinks: z.number().int().nonnegative(),
	requiredBy: z.array(z.string()),
});

const removedRow = z.object({
	version: z.string(),
	digest: z.string(),
});

const previewedRow = z.object({
	version: z.string(),
	digest: z.string(),
	foreign_links: z.coerce.number(),
});

type Uninstalled = z.infer<typeof uninstalledPlugin>;

function stillRequired(
	plugin: PluginId,
	requiring: readonly string[],
): OperationError {
	return new OperationError(
		"conflict",
		"plugin_required",
		`the plugin ${quote(plugin)} stays installed while the active plugins ${requiring.map(quote).join(", ")} require it; deactivate them first`,
	);
}

const uninstallationAudit = (
	_input: unknown,
	{ plugin, version, digest, source, data }: Uninstalled,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
	source,
	pluginData: data,
});

export function pluginUninstallationOperationsOf(attempted: AttemptedPlugins) {
	const { loaded } = attempted;
	return {
		previewPluginUninstallation: defineInstanceOperation({
			name: "previewPluginUninstallation",
			kind: "query",
			right: pluginManage.name,
			input: z.object({ plugin: pluginInput }),
			output: uninstallationPreview,
			errors: previewPluginUninstallationErrors,
			execute: async ({ plugin }, ctx) => {
				const { publisher, name } = pluginIdParts(plugin);
				const prefix = ownedNamePrefix(plugin);
				const [previewed] = z
					.array(previewedRow)
					.max(1)
					.parse(
						await ctx.sql`
							SELECT version, digest,
								(SELECT count(*) FROM core.links
									WHERE (from_plugin = ${plugin} OR to_plugin = ${plugin})
										AND NOT starts_with(link_type, ${prefix})) AS foreign_links
							FROM core.plugins
							WHERE publisher = ${publisher} AND name = ${name}`,
					);
				if (previewed === undefined) throw pluginNotInstalled(plugin);
				return {
					plugin,
					version: previewed.version,
					digest: previewed.digest,
					foreignLinks: previewed.foreign_links,
					requiredBy: [
						...(await activePluginsRequiring(ctx.sql, plugin, loaded)),
					],
				};
			},
		}),
		uninstallPlugin: defineInstanceOperation<
			RequestedUninstallation,
			Uninstalled
		>({
			name: "uninstallPlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: requestedUninstallation,
			output: uninstalledPlugin,
			errors: uninstallPluginErrors,
			auditSubject: uninstallationAudit,
			execute: async ({ plugin, data }, ctx) => {
				const removed = await removeInstallation(ctx.sql, plugin);
				const requiring = await activePluginsRequiring(ctx.sql, plugin, loaded);
				if (requiring.length > 0) throw stillRequired(plugin, requiring);
				await chooseData(ctx.sql, plugin, data, ctx.now());
				return {
					plugin,
					version: removed.version,
					digest: removed.digest,
					source: removed.source,
					data: CHOSEN_DATA[data],
					isRestartPending:
						data === "delete" || wasAttempted(attempted, plugin),
				};
			},
		}),
	};
}

type RemovedInstallation = {
	readonly version: string;
	readonly digest: string;
	readonly source: AuditedSource | null;
};

async function removeInstallation(
	sql: Sql,
	plugin: PluginId,
): Promise<RemovedInstallation> {
	await sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
	const source = await findInstalledPluginSource(sql, plugin);
	const { publisher, name } = pluginIdParts(plugin);
	const [removed] = z
		.array(removedRow)
		.max(1)
		.parse(
			await sql`
				DELETE FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}
				RETURNING version, digest`,
		);
	if (removed === undefined) throw pluginNotInstalled(plugin);
	await notifyInstalledPluginsChanged(sql);
	return { ...removed, source };
}

async function chooseData(
	sql: Sql,
	plugin: PluginId,
	data: DataChoice,
	now: Date,
): Promise<void> {
	switch (data) {
		case "keep":
			await withdrawPluginDataDeletion(sql, plugin);
			return;
		case "delete":
			await queuePluginDataDeletion(sql, plugin, now);
			return;
	}
}
