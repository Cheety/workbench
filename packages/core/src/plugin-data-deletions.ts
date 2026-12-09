import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import type { Logger } from "./logger.ts";
import { pluginSchemaName } from "./plugin-id.ts";

const queuedPlugin = z.object({ plugin: z.string() });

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
 * and fails the start.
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
