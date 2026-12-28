import { OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import {
	findInstalledPluginSource,
	installedPluginSource,
} from "./installed-plugin-source.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	type AttemptedPlugins,
	findUnmetWorkbenchRange,
	pluginManage,
	pluginNotInstalled,
} from "./plugin-administration.ts";
import { pluginsWithDataDeletion } from "./plugin-data-deletions.ts";
import { isPluginId, type PluginId, pluginIdParts } from "./plugin-id.ts";
import { downgradePluginErrors } from "./plugin-problems.ts";
import {
	findRestoreObstacles,
	migrationsToRestore,
} from "./plugin-snapshot-restores.ts";
import { failOnBrokenDependents } from "./plugin-updates.ts";
import { quote } from "./quote.ts";
import { waitForMigrationLock } from "./schema-migrations.ts";
import { notifyInstalledPluginsChanged } from "./started-plugins.ts";

const confirmedDowngrade = z.object({
	plugin: z.string().refine(isPluginId, "Not a plugin ID"),
	version: z.string().min(1),
	isDataLossAcknowledged: z.literal(true),
});

type ConfirmedDowngrade = z.infer<typeof confirmedDowngrade>;

export const downgradedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	replacedVersion: z.string(),
	source: installedPluginSource,
	takenAt: z.iso.datetime(),
});

type DowngradedPlugin = z.infer<typeof downgradedPlugin>;

const installedRow = z.object({
	version: z.string(),
	replaced_version: z.string().nullable(),
	replaced_artifact: z.instanceof(Uint8Array).nullable(),
});

const snapshotRow = z.object({
	id: z.string(),
	digest: z.string(),
	artifact: z.instanceof(Uint8Array),
	taken_at: z.date(),
});

const downgradeAudit = (
	_input: unknown,
	{ plugin, version, digest, source }: DowngradedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
	source,
});

function notOlder(plugin: PluginId, version: string, installed: string) {
	return new OperationError(
		"conflict",
		"plugin_downgrade_not_older",
		`the plugin ${quote(plugin)} is installed in version ${installed}, which is not newer than ${version}; a downgrade goes to an older version`,
	);
}

function dataDeletionPending(plugin: PluginId) {
	return new OperationError(
		"conflict",
		"plugin_data_deletion_pending",
		`the data of the plugin ${quote(plugin)} is deleted at the next start, together with its Snapshots; a downgrade is possible only after that start`,
	);
}

function snapshotNotFound(plugin: PluginId, version: string) {
	return new OperationError(
		"not_found",
		"plugin_snapshot_not_found",
		`no Snapshot of the plugin ${quote(plugin)} in version ${version} is kept; a downgrade goes only to the version of a kept Snapshot`,
	);
}

function snapshotNotRestorable(
	plugin: PluginId,
	version: string,
	missing: readonly string[],
) {
	return new OperationError(
		"conflict",
		"plugin_snapshot_not_restorable",
		`the Snapshot of the plugin ${quote(plugin)} in version ${version} names the applied migrations ${missing.map(quote).join(", ")}, which its artifact lacks; the next start could not restore it`,
	);
}

function snapshotRestoreBlocked(
	plugin: PluginId,
	version: string,
	obstacles: readonly string[],
) {
	return new OperationError(
		"conflict",
		"plugin_snapshot_restore_blocked",
		`the Snapshot of the plugin ${quote(plugin)} in version ${version} could not be restored at the next start, because ${obstacles.join("; ")}`,
	);
}

function incompatibleWorkbench(
	plugin: PluginId,
	version: string,
	unmet: string,
) {
	return new OperationError(
		"rejected",
		"plugin_incompatible_workbench",
		`${quote(plugin)} ${version} ${unmet}`,
	);
}

export function downgradePluginOperationOf(
	attempted: AttemptedPlugins,
	workbenchVersion: string,
) {
	return defineInstanceOperation<ConfirmedDowngrade, DowngradedPlugin>({
		name: "downgradePlugin",
		kind: "mutation",
		right: pluginManage.name,
		input: confirmedDowngrade,
		output: downgradedPlugin,
		errors: downgradePluginErrors,
		auditSubject: downgradeAudit,
		execute: async ({ plugin, version }, ctx) => {
			await waitForMigrationLock(ctx.sql);
			await ctx.sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
			const { publisher, name } = pluginIdParts(plugin);
			const [installed] = z
				.array(installedRow)
				.max(1)
				.parse(
					await ctx.sql`
						SELECT version, replaced_version, replaced_artifact FROM core.plugins
						WHERE publisher = ${publisher} AND name = ${name}`,
				);
			if (installed === undefined) throw pluginNotInstalled(plugin);
			if ((await pluginsWithDataDeletion(ctx.sql)).includes(plugin))
				throw dataDeletionPending(plugin);
			if (Bun.semver.order(version, installed.version) >= 0)
				throw notOlder(plugin, version, installed.version);
			const takenBackArtifact =
				installed.replaced_version === version
					? installed.replaced_artifact
					: null;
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
			if (takenBackArtifact === null)
				await failOnUnrestorableSnapshot(ctx.sql, plugin, version, snapshot);
			const unmet = await findUnmetWorkbenchRange(
				{ plugin, version, artifact: takenBackArtifact ?? snapshot.artifact },
				workbenchVersion,
			);
			if (unmet !== undefined)
				throw incompatibleWorkbench(plugin, version, unmet);
			await failOnBrokenDependents(ctx.sql, attempted, plugin, version);
			const digest =
				takenBackArtifact === null
					? await queueSnapshotRestore(ctx.sql, plugin, version, snapshot)
					: await takeBackQueuedUpdate(ctx.sql, plugin);
			const source = await findInstalledPluginSource(ctx.sql, plugin);
			await notifyInstalledPluginsChanged(ctx.sql);
			return {
				plugin,
				version,
				digest,
				replacedVersion: installed.version,
				source,
				takenAt: snapshot.taken_at.toISOString(),
			};
		},
	});
}

async function failOnUnrestorableSnapshot(
	sql: Sql,
	plugin: PluginId,
	version: string,
	snapshot: z.infer<typeof snapshotRow>,
): Promise<void> {
	const restorable = await migrationsToRestore(sql, plugin, {
		id: snapshot.id,
		version,
		artifact: snapshot.artifact,
	});
	switch (restorable.kind) {
		case "invalid":
		case "unsafe":
			throw new Error(
				`the artifact of the Snapshot of ${quote(plugin)} ${version} was verified when it was installed, but now: ${restorable.message}`,
			);
		case "read":
			break;
	}
	if (restorable.missing.length > 0)
		throw snapshotNotRestorable(plugin, version, restorable.missing);
	const obstacles = await findRestoreObstacles(sql, plugin, snapshot.id);
	if (obstacles.length > 0)
		throw snapshotRestoreBlocked(plugin, version, obstacles);
}

async function queueSnapshotRestore(
	sql: Sql,
	plugin: PluginId,
	version: string,
	snapshot: z.infer<typeof snapshotRow>,
): Promise<string> {
	const { publisher, name } = pluginIdParts(plugin);
	await sql`
		UPDATE core.plugins
		SET version = ${version},
			digest = ${snapshot.digest},
			artifact = ${snapshot.artifact},
			snapshot_to_restore = ${snapshot.id}::bigint,
			replaced_version = NULL,
			replaced_digest = NULL,
			replaced_artifact = NULL
		WHERE publisher = ${publisher} AND name = ${name}`;
	return snapshot.digest;
}

// The data belong to the version a queued update replaces, so going back to it
// restores no Snapshot; a restore an earlier downgrade queued stays queued.
async function takeBackQueuedUpdate(
	sql: Sql,
	plugin: PluginId,
): Promise<string> {
	const { publisher, name } = pluginIdParts(plugin);
	const [restored] = z.tuple([z.object({ digest: z.string() })]).parse([
		...(await sql`
			UPDATE core.plugins
			SET version = replaced_version,
				digest = replaced_digest,
				artifact = replaced_artifact,
				replaced_version = NULL,
				replaced_digest = NULL,
				replaced_artifact = NULL
			WHERE publisher = ${publisher} AND name = ${name}
			RETURNING digest`),
	]);
	return restored.digest;
}
