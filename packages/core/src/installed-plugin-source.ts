import type { Sql } from "@workbench/sdk";
import { z } from "zod";
import type { AuditedSource } from "./audit-subject.ts";
import { type PluginId, pluginIdParts } from "./plugin-id.ts";

const pluginSource = z.object({
	publisher: z.string(),
	url: z.string(),
});

export const installedPluginSource = pluginSource.nullable();

export async function findInstalledPluginSource(
	sql: Sql,
	plugin: PluginId,
): Promise<AuditedSource | null> {
	const { publisher, name } = pluginIdParts(plugin);
	const [source] = z
		.array(pluginSource)
		.max(1)
		.parse(
			await sql`
				SELECT plugin_sources.publisher, plugin_sources.url
				FROM core.plugins
				JOIN core.plugin_sources ON plugin_sources.id = plugins.source_id
				WHERE plugins.publisher = ${publisher}
					AND plugins.name = ${name}
					AND plugins.source = 'added'
				FOR SHARE OF plugin_sources`,
		);
	return source ?? null;
}
