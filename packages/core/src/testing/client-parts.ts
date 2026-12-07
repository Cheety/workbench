import { dirname, join } from "node:path";
import { clientCatalogSchema } from "../client/client-catalog.ts";
import type { ActivePlugin } from "../client/client-plugins.ts";
import { PluginChunks } from "../client/plugin-chunks.ts";
import type { PluginPackage } from "../kernel.ts";

const CATALOG_FILE = "catalog.ts";

function chunkOf({ pluginId }: PluginPackage): string {
	return `/assets/${pluginId.replace("/", "-")}.js`;
}

/**
 * The fixture plugins as `GET /api/plugins` lists them, each with the catalog
 * next to its client part and a chunk path `chunksOf` resolves.
 */
export async function activePluginsOf(
	packages: readonly PluginPackage[],
): Promise<readonly ActivePlugin[]> {
	return Promise.all(
		packages.map(async (pluginPackage) => {
			const { clientEntry, pluginId } = pluginPackage;
			if (clientEntry === undefined) return { name: pluginId, client: null };
			const catalog: unknown = (
				await import(join(dirname(clientEntry), CATALOG_FILE))
			).default;
			return {
				name: pluginId,
				client: {
					catalog: clientCatalogSchema.parse(catalog),
					chunk: chunkOf(pluginPackage),
				},
			};
		}),
	);
}

/** Loads the client part of a fixture plugin for the chunk path `activePluginsOf` gives it. */
export function chunksOf(packages: readonly PluginPackage[]): PluginChunks {
	const entries = new Map(
		packages.map((pluginPackage) => [
			chunkOf(pluginPackage),
			pluginPackage.clientEntry,
		]),
	);
	return new PluginChunks(async (chunk) => {
		const entry = entries.get(chunk);
		if (entry === undefined) throw new Error(`no client part at ${chunk}`);
		return import(entry);
	});
}
