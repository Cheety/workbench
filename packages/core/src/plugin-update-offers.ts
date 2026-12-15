import type { Sql } from "@workbench/sdk";
import { z } from "zod";
import { comparePluginIds } from "./plugin-id.ts";
import { isSemVerVersion } from "./semver-version.ts";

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
	// A source fetched before its offers had to be SemVer may still hold others.
	for (const offer of offers.filter(({ version }) =>
		isSemVerVersion(version),
	)) {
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
