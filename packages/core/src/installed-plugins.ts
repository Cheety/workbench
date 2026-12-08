import type { SQL } from "bun";
import { z } from "zod";
import {
	type OfferedArtifact,
	readBuiltInSources,
} from "./built-in-sources.ts";
import type { Logger } from "./logger.ts";
import { type LoadedPlugins, loadArtifacts } from "./plugin-artifacts.ts";
import { PLUGIN_ID_SEPARATOR, pluginId, pluginIdParts } from "./plugin-id.ts";

const BUILT_IN_SOURCE = "built_in";

export type BuiltInInstallation = {
	readonly sourcesDirectory: string;
	readonly now: () => Date;
	readonly logger: Logger;
};

/** The plugins marked active, loaded from the artifacts stored with them. */
export type ActivePlugins = {
	readonly active: readonly string[];
	readonly plugins: LoadedPlugins;
};

/**
 * Installs every plugin the built-in sources offer when no plugin is installed yet, marking
 * active exactly those whose artifact describes them as essential. While a built-in source
 * cannot be read or rejects an artifact it installs none, so a later start installs them all.
 * Once any plugin is installed it neither reads the built-in sources nor changes a plugin.
 * Instances starting against the same empty database install once.
 *
 * @throws when the sources directory exists but cannot be listed, or the database fails
 */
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

/**
 * Stores the artifact the built-in sources offer now for each built-in plugin, keeping whether
 * it is marked active, and installs the ones not installed yet by their essential mark. Lets a
 * development instance run what was just rebuilt.
 *
 * @throws when the sources directory exists but cannot be listed, or the database fails
 */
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

const digestRows = z.array(z.object({ digest: z.string() }));

/**
 * Loads the plugins marked active from their stored artifacts into the prepared cache. Keeps the
 * extraction of every installed artifact, since an instance started earlier with another active
 * set may share the cache and still serve it.
 */
export async function loadActivePlugins(
	sql: SQL,
	cacheDirectory: string,
): Promise<ActivePlugins> {
	const rows = activeRows.parse([
		...(await sql`
			SELECT publisher, name, version, digest, artifact
			FROM core.plugins
			WHERE active
			ORDER BY publisher, name`),
	]);
	const installed = digestRows.parse([
		...(await sql`SELECT digest FROM core.plugins`),
	]);
	const artifacts = rows.map((row) => ({
		pluginId: pluginId(`${row.publisher}${PLUGIN_ID_SEPARATOR}${row.name}`),
		version: row.version,
		digest: row.digest,
		bytes: row.artifact,
	}));
	return {
		active: artifacts.map((artifact) => artifact.pluginId),
		plugins: await loadArtifacts(
			cacheDirectory,
			artifacts,
			new Set(installed.map(({ digest }) => digest)),
		),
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
