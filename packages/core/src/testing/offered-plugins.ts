import { hostname } from "node:os";
import { readBuiltInSources } from "../built-in-sources.ts";
import type { BuiltInSourcesConfig } from "../config.ts";
import { type LoadedPlugins, loadArtifacts } from "../plugin-artifacts.ts";
import { prepareArtifactCache } from "../plugin-cache.ts";

export async function loadEveryOfferedPlugin({
	sourcesDirectory,
	cacheDirectory,
}: BuiltInSourcesConfig): Promise<LoadedPlugins> {
	const read = await readBuiltInSources(sourcesDirectory);
	if (read.kind === "missing")
		throw new Error(`the built-in sources in ${sourcesDirectory} are missing`);
	const loaded = await loadArtifacts(
		await prepareArtifactCache(cacheDirectory, {
			hostname: hostname(),
			pid: process.pid,
		}),
		read.offered,
	);
	return {
		...loaded,
		discovery: {
			packages: loaded.discovery.packages,
			unreadable: read.unreadable,
			rejected: [...read.rejected, ...loaded.discovery.rejected],
		},
	};
}
