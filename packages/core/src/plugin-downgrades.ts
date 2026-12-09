import { OperationError } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	type AttemptedPlugins,
	pluginManage,
	pluginNotInstalled,
} from "./plugin-administration.ts";
import { pluginsWithDataDeletion } from "./plugin-data-deletions.ts";
import { isPluginId, pluginId, pluginIdParts } from "./plugin-id.ts";
import { migrationsToRestore } from "./plugin-snapshot-restores.ts";
import { failOnBrokenDependents } from "./plugin-updates.ts";
import { quote } from "./quote.ts";
import { waitForMigrationLock } from "./schema-migrations.ts";

const confirmedDowngrade = z.object({
	plugin: z.string().refine(isPluginId, "Not a plugin ID"),
	version: z.string().min(1),
	isDataLossAcknowledged: z.literal(true),
});

type ConfirmedDowngrade = z.infer<typeof confirmedDowngrade>;

const downgradedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	replacedVersion: z.string(),
	takenAt: z.iso.datetime(),
});

type DowngradedPlugin = z.infer<typeof downgradedPlugin>;

const installedRow = z.object({ version: z.string() });

const snapshotRow = z.object({
	id: z.string(),
	digest: z.string(),
	artifact: z.instanceof(Uint8Array),
	taken_at: z.date(),
});

const downgradeAudit = (
	_input: unknown,
	{ plugin, version, digest }: DowngradedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
});

function notOlder(plugin: string, version: string, installed: string) {
	return new OperationError(
		"conflict",
		"plugin_downgrade_not_older",
		`the plugin ${quote(plugin)} is installed in version ${installed}, which is not newer than ${version}; a downgrade goes to an older version`,
	);
}

function dataDeletionPending(plugin: string) {
	return new OperationError(
		"conflict",
		"plugin_data_deletion_pending",
		`the data of the plugin ${quote(plugin)} is deleted at the next start, together with its Snapshots; a downgrade is possible only after that start`,
	);
}

function snapshotNotFound(plugin: string, version: string) {
	return new OperationError(
		"not_found",
		"plugin_snapshot_not_found",
		`no Snapshot of the plugin ${quote(plugin)} in version ${version} is kept; a downgrade goes only to the version of a kept Snapshot`,
	);
}

function snapshotNotRestorable(
	plugin: string,
	version: string,
	missing: readonly string[],
) {
	return new OperationError(
		"conflict",
		"plugin_snapshot_not_restorable",
		`the Snapshot of the plugin ${quote(plugin)} in version ${version} names the applied migrations ${missing.map(quote).join(", ")}, which its artifact lacks; the next start could not restore it`,
	);
}

/**
 * Installs the version of the newest kept Snapshot and queues that Snapshot;
 * the next start restores the plugin's schema and core rows from it. The data
 * the plugin wrote since the Snapshot is lost, so the caller acknowledges it.
 */
export function downgradePluginOperationOf(attempted: AttemptedPlugins) {
	return defineInstanceOperation<ConfirmedDowngrade, DowngradedPlugin>({
		name: "downgradePlugin",
		kind: "mutation",
		right: pluginManage.name,
		input: confirmedDowngrade,
		output: downgradedPlugin,
		auditSubject: downgradeAudit,
		execute: async ({ plugin, version }, ctx) => {
			await waitForMigrationLock(ctx.sql);
			await ctx.sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
			const { publisher, name } = pluginIdParts(pluginId(plugin));
			const [installed] = z
				.array(installedRow)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT version FROM core.plugins
						WHERE publisher = ${publisher} AND name = ${name}`,
				);
			if (installed === undefined) throw pluginNotInstalled(plugin);
			if ((await pluginsWithDataDeletion(ctx.sql)).includes(plugin))
				throw dataDeletionPending(plugin);
			if (Bun.semver.order(version, installed.version) >= 0)
				throw notOlder(plugin, version, installed.version);
			const [snapshot] = z
				.array(snapshotRow)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT id::text, digest, artifact, taken_at FROM core.plugin_snapshots
						WHERE plugin = ${plugin} AND version = ${version}
						ORDER BY taken_at DESC, id DESC
						LIMIT 1`,
				);
			if (snapshot === undefined) throw snapshotNotFound(plugin, version);
			const { missing } = await migrationsToRestore(ctx.sql, plugin, {
				id: snapshot.id,
				version,
				artifact: snapshot.artifact,
			});
			if (missing.length > 0)
				throw snapshotNotRestorable(plugin, version, missing);
			await failOnBrokenDependents(ctx.sql, attempted, plugin, version);
			await ctx.sql`
				UPDATE core.plugins
				SET version = ${version},
					digest = ${snapshot.digest},
					artifact = ${snapshot.artifact},
					snapshot_to_restore = ${snapshot.id}::bigint,
					replaced_version = NULL,
					replaced_digest = NULL,
					replaced_artifact = NULL
				WHERE publisher = ${publisher} AND name = ${name}`;
			return {
				plugin,
				version,
				digest: snapshot.digest,
				replacedVersion: installed.version,
				takenAt: snapshot.taken_at.toISOString(),
			};
		},
	});
}
