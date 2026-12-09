import type { SQL } from "bun";
import { z } from "zod";
import type { Logger } from "./logger.ts";
import { pluginId, pluginIdParts, pluginSchemaName } from "./plugin-id.ts";

/** How many Snapshots of a plugin the instance keeps; older ones go. */
export const KEPT_SNAPSHOTS_PER_PLUGIN = 3;

export type SnapshotTaking = {
	readonly now: () => Date;
	readonly logger: Logger;
};

const updatedPlugin = z.object({ plugin: z.string() });

const replacedRow = z.object({
	version: z.string(),
	replaced_version: z.string(),
	replaced_digest: z.string(),
	replaced_artifact: z.instanceof(Uint8Array),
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

/**
 * Takes one Snapshot of each plugin marked active whose version changed
 * since its schema last migrated: the replaced version with its artifact,
 * every row of its schema and its rows in the core tables. Afterwards the
 * plugin no longer names a replaced version, so a later start takes none.
 * The caller holds the migration lock, so no start migrates meanwhile and
 * two starts never take the same Snapshot (ADR-0072).
 */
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
	plugin: string,
	takenAt: Date,
): Promise<{ version: string; replacedBy: string } | undefined> {
	const { publisher, name } = pluginIdParts(pluginId(plugin));
	const [replaced] = z
		.array(replacedRow)
		.max(1)
		.parse(
			await sql`
				SELECT version, replaced_version, replaced_digest, replaced_artifact
				FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}
					AND replaced_version IS NOT NULL
				FOR UPDATE`,
		);
	if (replaced === undefined) return undefined;
	const [snapshot] = z.tuple([takenSnapshot]).parse([
		...(await sql`
				INSERT INTO core.plugin_snapshots (plugin, version, digest, artifact, replaced_by_version, taken_at)
				VALUES (${plugin}, ${replaced.replaced_version}, ${replaced.replaced_digest},
					${replaced.replaced_artifact}, ${replaced.version}, ${takenAt})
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
	await sql`
		UPDATE core.plugins
		SET replaced_version = NULL, replaced_digest = NULL, replaced_artifact = NULL
		WHERE publisher = ${publisher} AND name = ${name}`;
	return { version: replaced.replaced_version, replacedBy: replaced.version };
}

async function keepSchemaRows(
	sql: SQL,
	snapshot: string,
	plugin: string,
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
	plugin: string,
): Promise<void> {
	const schema = pluginSchemaName(plugin);
	const prefix = `${plugin}.`;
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
		FROM core.jobs kept WHERE starts_with(name, ${prefix})`;
}
