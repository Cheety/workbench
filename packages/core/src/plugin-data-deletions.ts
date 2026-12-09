import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import type { Logger } from "./logger.ts";
import { pluginSchemaName } from "./plugin-id.ts";
import { quote } from "./quote.ts";

const queuedPlugin = z.object({ plugin: z.string() });

const dependentObject = z.object({ dependent: z.string() });

/**
 * Objects outside the schema of `plugin` depend on objects inside it, so
 * dropping the schema would drop them, or a column with its values, as well.
 * `dependents` describes them as Postgres does, ordered.
 */
class PluginSchemaDependedOnError extends Error {
	readonly plugin: string;
	readonly dependents: readonly string[];

	constructor(plugin: string, dependents: readonly string[]) {
		super(
			`the data of plugin ${quote(plugin)} is not deleted, because objects outside its schema depend on it: ${dependents.join("; ")}`,
		);
		this.name = "PluginSchemaDependedOnError";
		this.plugin = plugin;
		this.dependents = dependents;
	}
}

/** The plugins whose data the next start deletes, ordered by plugin ID. */
export async function pluginsWithDataDeletion(
	sql: Sql,
): Promise<readonly string[]> {
	return z
		.array(queuedPlugin)
		.parse(
			await sql`SELECT plugin FROM core.plugin_data_deletions ORDER BY plugin`,
		)
		.map(({ plugin }) => plugin);
}

/**
 * Queues the deletion of all data of `plugin` for the next start. Queuing it
 * twice keeps one deletion.
 */
export async function queuePluginDataDeletion(
	sql: Sql,
	plugin: string,
	requestedAt: Date,
): Promise<void> {
	await sql`
		INSERT INTO core.plugin_data_deletions (plugin, requested_at)
		VALUES (${plugin}, ${requestedAt})
		ON CONFLICT (plugin) DO UPDATE SET requested_at = EXCLUDED.requested_at`;
}

/** Withdraws a queued deletion of the data of `plugin`, if there is one. */
export async function withdrawPluginDataDeletion(
	sql: Sql,
	plugin: string,
): Promise<void> {
	await sql`DELETE FROM core.plugin_data_deletions WHERE plugin = ${plugin}`;
}

/**
 * Deletes the data of every plugin queued for it: its schema with its
 * migration history, its objects with their links and documents, the links of
 * its link types, its setting values and locks, its jobs, the event deliveries
 * to its handlers, the approvals of its overrides and the shortcuts of its
 * commands. Runs at the start
 * before the kernel loads plugins, so no running plugin still writes the data.
 * Each plugin goes in its own transaction; a deletion that fails stays queued
 * and fails the start. It fails with `PluginSchemaDependedOnError` while an
 * object outside the plugin's schema, such as a view, a column of one of its
 * types or a foreign key in another plugin's schema, depends on it.
 */
export async function deleteDataOfUninstalledPlugins(
	sql: SQL,
	logger: Logger,
): Promise<void> {
	for (const plugin of await pluginsWithDataDeletion(sql)) {
		const isDeleted = await sql.begin(async (transaction) => {
			const [claimed] = z
				.array(queuedPlugin)
				.max(1)
				.parse(
					await transaction`
						DELETE FROM core.plugin_data_deletions WHERE plugin = ${plugin}
						RETURNING plugin`,
				);
			if (claimed === undefined) return false;
			await deletePluginData(transaction, plugin);
			return true;
		});
		if (isDeleted) logger.info("plugin data deleted", { plugin });
	}
}

async function deletePluginData(sql: SQL, plugin: string): Promise<void> {
	const schema = pluginSchemaName(plugin);
	const prefix = `${plugin}.`;
	const dependents = await findDependentsOutside(sql, schema);
	if (dependents.length > 0)
		throw new PluginSchemaDependedOnError(plugin, dependents);
	await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await sql`DELETE FROM core.migrations WHERE schema_name = ${schema}`;
	await sql`DELETE FROM core.objects WHERE plugin = ${plugin}`;
	await sql`DELETE FROM core.links WHERE starts_with(link_type, ${prefix})`;
	await sql`DELETE FROM core.instance_setting_values WHERE starts_with(setting, ${prefix})`;
	await sql`DELETE FROM core.workspace_setting_values WHERE starts_with(setting, ${prefix})`;
	await sql`DELETE FROM core.user_setting_values WHERE starts_with(setting, ${prefix})`;
	await sql`DELETE FROM core.setting_locks WHERE starts_with(setting, ${prefix})`;
	await sql`DELETE FROM core.jobs WHERE starts_with(name, ${prefix})`;
	await sql`DELETE FROM core.event_deliveries WHERE subscriber = ${plugin}`;
	await sql`DELETE FROM core.override_approvals WHERE plugin = ${plugin}`;
	await sql`DELETE FROM core.shortcuts WHERE starts_with(command, ${prefix})`;
}

async function findDependentsOutside(
	sql: SQL,
	schema: string,
): Promise<readonly string[]> {
	return z
		.array(dependentObject)
		.parse(
			await sql`
				WITH RECURSIVE dropped (classid, objid, objsubid, namespace, is_part) AS (
					SELECT 'pg_namespace'::regclass::oid, oid, 0, oid, false
					FROM pg_namespace WHERE nspname = ${schema}
					UNION
					SELECT d.classid, d.objid, d.objsubid,
						CASE
							WHEN part.is_part THEN dropped.namespace
							WHEN d.classid = 'pg_rewrite'::regclass THEN (
								SELECT c.relnamespace FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
								WHERE r.oid = d.objid)
							WHEN d.classid = 'pg_trigger'::regclass THEN (
								SELECT c.relnamespace FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
								WHERE t.oid = d.objid)
							WHEN d.classid = 'pg_attrdef'::regclass THEN (
								SELECT c.relnamespace FROM pg_attrdef a JOIN pg_class c ON c.oid = a.adrelid
								WHERE a.oid = d.objid)
							WHEN d.classid = 'pg_policy'::regclass THEN (
								SELECT c.relnamespace FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
								WHERE p.oid = d.objid)
							ELSE (
								SELECT n.oid FROM pg_namespace n
								WHERE n.nspname = (pg_identify_object(d.classid, d.objid, d.objsubid)).schema)
						END,
						part.is_part
					FROM pg_depend d
					JOIN dropped ON d.refclassid = dropped.classid AND d.refobjid = dropped.objid
						AND (dropped.objsubid = 0 OR d.refobjsubid = dropped.objsubid)
					CROSS JOIN LATERAL (
						SELECT d.deptype = 'i' OR (d.classid = 'pg_class'::regclass AND EXISTS (
							SELECT FROM pg_class c
							WHERE c.oid = d.objid AND c.relnamespace = 'pg_toast'::regnamespace
						)) AS is_part
					) part
				)
				SELECT DISTINCT pg_describe_object(classid, objid, objsubid) AS dependent
				FROM dropped
				WHERE NOT is_part
					AND namespace IS DISTINCT FROM (SELECT oid FROM pg_namespace WHERE nspname = ${schema})
				ORDER BY dependent`,
		)
		.map(({ dependent }) => dependent);
}
