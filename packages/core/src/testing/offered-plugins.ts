import { readBuiltInSources } from "../built-in-sources.ts";
import type { BuiltInSourcesConfig } from "../config.ts";
import {
	type LoadedPlugins,
	loadArtifacts,
	prepareArtifactCache,
} from "../plugin-artifacts.ts";

/**
 * Loads every plugin the built-in sources offer, as an instance would after installing all of
 * them and marking them active. Unreadable sources and the artifacts the sources or the loading
 * reject end up in the discovery.
 */
export async function loadEveryOfferedPlugin({
	sourcesDirectory,
	cacheDirectory,
}: BuiltInSourcesConfig): Promise<LoadedPlugins> {
	const read = await readBuiltInSources(sourcesDirectory);
	if (read.kind === "missing")
		throw new Error(`the built-in sources in ${sourcesDirectory} are missing`);
	await prepareArtifactCache(cacheDirectory);
	const loaded = await loadArtifacts(cacheDirectory, read.offered, new Set());
	return {
		...loaded,
		discovery: {
			packages: loaded.discovery.packages,
			unreadable: read.unreadable,
			rejected: [...read.rejected, ...loaded.discovery.rejected],
		},
	};
}
