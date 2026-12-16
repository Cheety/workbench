import type { SQL } from "bun";
import { z } from "zod";
import type { Logger } from "./logger.ts";
import {
	isPluginId,
	ownedNamePrefix,
	type PluginId,
	pluginIdParts,
	pluginSchemaName,
} from "./plugin-id.ts";
import type { LoadedPlugin } from "./started-plugins.ts";

const KEPT_SNAPSHOTS_PER_PLUGIN = 3;

/**
 * What a Snapshot holds: format 1 (ADR-0072) lacks the documents, shortcuts,
 * override approvals and event deliveries of the plugin, format 2 (ADR-0081)
 * holds them.
 */
export type SnapshotFormat = 1 | 2;

const TAKEN_FORMAT: SnapshotFormat = 2;

export type SnapshotTaking = {
	readonly now: () => Date;
	readonly logger: Logger;
};

const updatedPlugin = z.object({ plugin: z.string().refine(isPluginId) });

const replacedRow = z.object({
	version: z.string(),
	replaced_version: z.string(),
	replaced_digest: z.string(),
	replaced_artifact: z.instanceof(Uint8Array),
	started_digest: z.string().nullable(),
});

const takenSnapshot = z.object({ id: z.string() });

const schemaRelation = z.object({
	relation: z.string(),
	qualified: z.string(),
	is_sequence: z.boolean(),
});

const TABLE_ROW = "to_jsonb(kept)";

const SEQUENCE_STATE =
	"jsonb_build_object('last_value', kept.last_value, 'is_called', kept.is_called)";

export async function takePluginSnapshots(
	sql: SQL,
	{ now, logger }: SnapshotTaking,
): Promise<void> {
	const updated = z.array(updatedPlugin).parse(
		await sql`
			SELECT publisher || '/' || name AS plugin FROM core.plugins
			WHERE active AND replaced_version IS NOT NULL
			ORDER BY publisher, name`,
	);
	for (const { plugin } of updated) {
		const taken = await sql.begin((transaction) =>
			takeSnapshot(transaction, plugin, now()),
		);
		if (taken !== undefined)
			logger.info("plugin snapshot taken", {
				plugin,
				version: taken.version,
				replacedBy: taken.replacedBy,
			});
	}
}

async function takeSnapshot(
	sql: SQL,
	plugin: PluginId,
	takenAt: Date,
): Promise<{ version: string; replacedBy: string } | undefined> {
	const { publisher, name } = pluginIdParts(plugin);
	const [replaced] = z
		.array(replacedRow)
		.max(1)
		.parse(
			await sql`
				SELECT version, replaced_version, replaced_digest, replaced_artifact, started_digest
				FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}
					AND replaced_version IS NOT NULL
				FOR UPDATE`,
		);
	if (replaced === undefined) return undefined;
	// A Snapshot under a version that never started would offer a downgrade to a
	// version that never ran. Below any migrations of that version lie the data
	// of the version that last started, which the newest Snapshot already keeps.
	if (replaced.replaced_digest !== replaced.started_digest) {
		await forgetReplacedVersion(sql, plugin);
		return undefined;
	}
	const [snapshot] = z.tuple([takenSnapshot]).parse([
		...(await sql`
				INSERT INTO core.plugin_snapshots (plugin, version, digest, artifact, replaced_by_version, taken_at, format)
				VALUES (${plugin}, ${replaced.replaced_version}, ${replaced.replaced_digest},
					${replaced.replaced_artifact}, ${replaced.version}, ${takenAt}, ${TAKEN_FORMAT})
				RETURNING id::text`),
	]);
	await keepSchemaRows(sql, snapshot.id, plugin);
	await keepCoreRows(sql, snapshot.id, plugin);
	await sql`
		DELETE FROM core.plugin_snapshots
		WHERE plugin = ${plugin}
			AND id NOT IN (
				SELECT id FROM core.plugin_snapshots WHERE plugin = ${plugin}
				ORDER BY id DESC LIMIT ${KEPT_SNAPSHOTS_PER_PLUGIN})`;
	await forgetReplacedVersion(sql, plugin);
	return { version: replaced.replaced_version, replacedBy: replaced.version };
}

async function forgetReplacedVersion(
	sql: SQL,
	plugin: PluginId,
): Promise<void> {
	const { publisher, name } = pluginIdParts(plugin);
	await sql`
		UPDATE core.plugins
		SET replaced_version = NULL, replaced_digest = NULL, replaced_artifact = NULL
		WHERE publisher = ${publisher} AND name = ${name}`;
}

/**
 * Remembers the artifact each plugin started with, so that a Snapshot is only
 * taken of data a version that started wrote. An artifact the plugin no
 * longer has stays unremembered: a later start has replaced it.
 */
export async function rememberStartedArtifacts(
	sql: SQL,
	started: readonly LoadedPlugin[],
): Promise<void> {
	// The start writes outside the migration lock, so a slow process may still
	// hold an artifact that another process has since replaced and started.
	await sql`
		UPDATE core.plugins
		SET started_digest = started.digest
		FROM jsonb_to_recordset(${JSON.stringify(started)}::text::jsonb)
			AS started (plugin text, digest text)
		WHERE publisher || '/' || name = started.plugin
			AND started.digest IN (plugins.digest, plugins.replaced_digest)`;
}

async function keepSchemaRows(
	sql: SQL,
	snapshot: string,
	plugin: PluginId,
): Promise<void> {
	const relations = z.array(schemaRelation).parse(
		await sql`
			SELECT namespace.nspname || '.' || class.relname AS relation,
				format('%I.%I', namespace.nspname, class.relname) AS qualified,
				class.relkind = 'S' AS is_sequence
			FROM pg_class class
			JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
			WHERE namespace.nspname = ${pluginSchemaName(plugin)}
				AND class.relkind IN ('r', 'S')
			ORDER BY class.relname`,
	);
	for (const { relation, qualified, is_sequence } of relations)
		await sql.unsafe(
			`INSERT INTO core.plugin_snapshot_rows (snapshot_id, relation, content)
			SELECT $1::bigint, $2, ${is_sequence ? SEQUENCE_STATE : TABLE_ROW} FROM ${qualified} kept`,
			[snapshot, relation],
		);
}

async function keepCoreRows(
	sql: SQL,
	snapshot: string,
	plugin: PluginId,
): Promise<void> {
	const schema = pluginSchemaName(plugin);
	const prefix = ownedNamePrefix(plugin);
	await sql`
		INSERT INTO core.plugin_snapshot_rows (snapshot_id, relation, content)
		SELECT ${snapshot}::bigint, 'core.migrations', to_jsonb(kept)
		FROM core.migrations kept WHERE schema_name = ${schema}
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.objects', to_jsonb(kept)
		FROM core.objects kept WHERE plugin = ${plugin}
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.links', to_jsonb(kept)
		FROM core.links kept WHERE starts_with(link_type, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.instance_setting_values', to_jsonb(kept)
		FROM core.instance_setting_values kept WHERE starts_with(setting, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.workspace_setting_values', to_jsonb(kept)
		FROM core.workspace_setting_values kept WHERE starts_with(setting, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.user_setting_values', to_jsonb(kept)
		FROM core.user_setting_values kept WHERE starts_with(setting, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.setting_locks', to_jsonb(kept)
		FROM core.setting_locks kept WHERE starts_with(setting, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.jobs', to_jsonb(kept)
		FROM core.jobs kept WHERE starts_with(name, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.collab_documents', to_jsonb(kept)
		FROM core.collab_documents kept WHERE plugin = ${plugin}
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.collab_updates', to_jsonb(kept)
		FROM core.collab_updates kept
		JOIN core.collab_documents document USING (document_id)
		WHERE document.plugin = ${plugin}
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.shortcuts', to_jsonb(kept)
		FROM core.shortcuts kept WHERE starts_with(command, ${prefix})
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.override_approvals', to_jsonb(kept)
		FROM core.override_approvals kept WHERE plugin = ${plugin}
		UNION ALL
		SELECT ${snapshot}::bigint, 'core.event_deliveries', to_jsonb(kept)
		FROM core.event_deliveries kept WHERE subscriber = ${plugin}`;
}
