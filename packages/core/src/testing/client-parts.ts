import { checkClientCatalog } from "../client/client-catalog.ts";
import type { ActivePlugin } from "../client/client-plugins.ts";
import { PluginChunks } from "../client/plugin-chunks.ts";
import type { PluginPackage } from "../kernel.ts";

function chunkOf({ pluginId }: PluginPackage): string {
	return `/plugins/${pluginId.replace("/", "-")}/client/index.js`;
}

function stylesheetOf({ pluginId }: PluginPackage): string {
	return `/plugins/${pluginId.replace("/", "-")}/client/index.css`;
}

export async function activePluginsOf(
	packages: readonly PluginPackage[],
): Promise<readonly ActivePlugin[]> {
	return Promise.all(
		packages.map(async (pluginPackage) => {
			const { clientCatalog, pluginId } = pluginPackage;
			if (clientCatalog === undefined) return { name: pluginId, client: null };
			const shaped = checkClientCatalog((await import(clientCatalog)).default);
			if (shaped.problem !== undefined)
				throw new Error(
					`the catalog of the plugin ${pluginId} in ${clientCatalog} is invalid: ${shaped.problem}`,
				);
			return {
				name: pluginId,
				client: {
					catalog: shaped.catalog,
					chunk: chunkOf(pluginPackage),
					stylesheet: stylesheetOf(pluginPackage),
				},
			};
		}),
	);
}

export function chunksOf(packages: readonly PluginPackage[]): PluginChunks {
	const entries = new Map(
		packages.map((pluginPackage) => [
			chunkOf(pluginPackage),
			pluginPackage.clientEntry,
		]),
	);
	return new PluginChunks(
		async (chunk) => {
			const entry = entries.get(chunk);
			if (entry === undefined) throw new Error(`no client part at ${chunk}`);
			return import(entry);
		},
		async (chunk) => (entries.has(chunk) ? 200 : 404),
		() => {},
	);
}
