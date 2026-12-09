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
 * installed from a source that still exists, the newest offered version by
 * SemVer if it is newer than the installed one; at most one per plugin, even
 * when the source lists the plugin in several versions. Offers without a
 * known digest name no update, since an update needs one to be confirmed.
 */
export async function findAvailableUpdates(
	sql: Sql,
): Promise<readonly AvailableUpdate[]> {
	const offers = z.array(offerRow).parse(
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
	);
	const newest = new Map<string, AvailableUpdate>();
	for (const offer of offers) {
		const newerThan =
			newest.get(offer.plugin)?.version ?? offer.installed_version;
		if (Bun.semver.order(offer.version, newerThan) > 0)
			newest.set(offer.plugin, {
				plugin: offer.plugin,
				installedVersion: offer.installed_version,
				version: offer.version,
				digest: offer.digest,
			});
	}
	return [...newest.values()].toSorted((left, right) =>
		comparePluginIds(left.plugin, right.plugin),
	);
}
