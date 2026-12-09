import type { Sql } from "@workbench/sdk";
import { z } from "zod";
import { comparePluginIds } from "./plugin-id.ts";

/** An installed plugin whose source offers a newer version. */
export type AvailableUpdate = {
	readonly plugin: string;
	readonly installedVersion: string;
	readonly version: string;
	readonly digest: string;
};

const offerRow = z.object({
	plugin: z.string(),
	installed_version: z.string(),
	version: z.string(),
	digest: z.string(),
});

/**
 * The updates the stored offers of the sources name: for each plugin
 * installed from a source that still exists, the offered version if it is
 * newer by SemVer than the installed one. Offers without a known digest
 * name no update, since an update needs one to be confirmed.
 */
export async function findAvailableUpdates(
	sql: Sql,
): Promise<readonly AvailableUpdate[]> {
	return z
		.array(offerRow)
		.parse(
			await sql`
				SELECT plugins.publisher || '/' || plugins.name AS plugin,
					plugins.version AS installed_version,
					offer.version,
					offer.sha256 AS digest
				FROM core.plugins
				JOIN core.plugin_sources ON plugin_sources.id = plugins.source_id
				CROSS JOIN LATERAL jsonb_to_recordset(plugin_sources.offered)
					AS offer (id text, version text, sha256 text)
				WHERE plugins.source = 'added'
					AND offer.id = plugins.publisher || '/' || plugins.name
					AND offer.sha256 IS NOT NULL`,
		)
		.filter((row) => Bun.semver.order(row.version, row.installed_version) > 0)
		.map((row) => ({
			plugin: row.plugin,
			installedVersion: row.installed_version,
			version: row.version,
			digest: row.digest,
		}))
		.toSorted((left, right) => comparePluginIds(left.plugin, right.plugin));
}
