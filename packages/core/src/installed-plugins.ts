import type { SQL } from "bun";
import { z } from "zod";
import {
	type OfferedArtifact,
	readBuiltInSources,
} from "./built-in-sources.ts";
import type { Logger } from "./logger.ts";
import { type LoadedPlugins, loadArtifacts } from "./plugin-artifacts.ts";
import type { ArtifactCache } from "./plugin-cache.ts";
import { PLUGIN_ID_SEPARATOR, pluginId, pluginIdParts } from "./plugin-id.ts";
import type { LoadedPlugin } from "./started-plugins.ts";

const BUILT_IN_SOURCE = "built_in";

export type BuiltInInstallation = {
	readonly sourcesDirectory: string;
	readonly now: () => Date;
	readonly logger: Logger;
};

export type ActivePlugins = {
	readonly active: readonly string[];
	readonly loaded: readonly LoadedPlugin[];
	readonly plugins: LoadedPlugins;
};

export async function installBuiltInPluginsOnFirstStart(
	sql: SQL,
	installation: BuiltInInstallation,
): Promise<void> {
	if (await hasInstalledPlugins(sql)) return;
	const { offered, isComplete } = await builtInOffer(installation);
	if (offered.length === 0 || !isComplete) return;
	const installed = await sql.begin(async (transaction) => {
		await transaction`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
		if (await hasInstalledPlugins(transaction)) return false;
		await transaction`
			INSERT INTO core.plugins ${transaction(rowsOf(offered, installation.now()))}`;
		return true;
	});
	if (installed) reportInstalled(offered, installation.logger);
}

export async function refreshBuiltInPlugins(
	sql: SQL,
	installation: BuiltInInstallation,
): Promise<void> {
	const { offered } = await builtInOffer(installation);
	if (offered.length === 0) return;
	await sql`
		INSERT INTO core.plugins ${sql(rowsOf(offered, installation.now()))}
		ON CONFLICT (publisher, name) DO UPDATE
		SET version = EXCLUDED.version,
			digest = EXCLUDED.digest,
			artifact = EXCLUDED.artifact
		WHERE plugins.source = ${BUILT_IN_SOURCE}`;
}

const activeRows = z.array(
	z.object({
		publisher: z.string(),
		name: z.string(),
		version: z.string(),
		digest: z.string(),
		artifact: z.instanceof(Uint8Array),
	}),
);

export async function loadActivePlugins(
	sql: SQL,
	cache: ArtifactCache,
): Promise<ActivePlugins> {
	const rows = activeRows.parse([
		...(await sql`
			SELECT publisher, name, version, digest, artifact
			FROM core.plugins
			WHERE active
			ORDER BY publisher, name`),
	]);
	const artifacts = rows.map((row) => ({
		pluginId: pluginId(`${row.publisher}${PLUGIN_ID_SEPARATOR}${row.name}`),
		version: row.version,
		digest: row.digest,
		bytes: row.artifact,
	}));
	return {
		active: artifacts.map((artifact) => artifact.pluginId),
		loaded: artifacts.map(({ pluginId, version, digest }) => ({
			plugin: pluginId,
			version,
			digest,
		})),
		plugins: await loadArtifacts(cache, artifacts),
	};
}

const existsRow = z.tuple([z.object({ installed: z.boolean() })]);

async function hasInstalledPlugins(sql: SQL): Promise<boolean> {
	const [{ installed }] = existsRow.parse([
		...(await sql`SELECT EXISTS (SELECT FROM core.plugins) AS installed`),
	]);
	return installed;
}

type BuiltInOffer = {
	readonly offered: readonly OfferedArtifact[];
	readonly isComplete: boolean;
};

async function builtInOffer({
	sourcesDirectory,
	logger,
}: BuiltInInstallation): Promise<BuiltInOffer> {
	const read = await readBuiltInSources(sourcesDirectory);
	if (read.kind === "missing") {
		logger.warn("built-in sources missing", { directory: sourcesDirectory });
		return { offered: [], isComplete: true };
	}
	for (const unreadable of read.unreadable)
		logger.error("plugin package ignored", unreadable);
	for (const failure of read.rejected)
		logger.error("plugin not installed", failure);
	return {
		offered: read.offered,
		isComplete: read.unreadable.length === 0 && read.rejected.length === 0,
	};
}

function rowsOf(offered: readonly OfferedArtifact[], installedAt: Date) {
	return offered.map((artifact) => ({
		...pluginIdParts(pluginId(artifact.pluginId)),
		version: artifact.version,
		digest: artifact.digest,
		source: BUILT_IN_SOURCE,
		active: artifact.essential,
		artifact: artifact.bytes,
		installed_at: installedAt,
	}));
}

function reportInstalled(
	offered: readonly OfferedArtifact[],
	logger: Logger,
): void {
	logger.info("plugins installed", {
		plugins: offered.map(({ pluginId }) => pluginId),
		active: offered
			.filter(({ essential }) => essential)
			.map(({ pluginId }) => pluginId),
	});
}
