import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { describeThrown } from "./failure-reason.ts";
import type { JobRegistry } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import { PLUGIN_ID_SEPARATOR } from "./plugin-id.ts";
import { isCoreSchemaMigrated } from "./schema-migrations.ts";

/**
 * The channel on which the main process tells the Worker-Prozesse that the
 * active plugins in `core.plugins` changed, or that it started the ones there.
 */
export const INSTALLED_PLUGINS_CHANNEL = "core_installed_plugins";

/** An active plugin as a process loads it: its ID, version and artifact digest. */
export type LoadedPlugin = {
	readonly plugin: string;
	readonly version: string;
	readonly digest: string;
};

const loadedPluginRows = z.array(
	z.object({
		publisher: z.string(),
		name: z.string(),
		version: z.string(),
		digest: z.string(),
	}),
);

function loadedPluginsOf(rows: Iterable<unknown>): readonly LoadedPlugin[] {
	return loadedPluginRows.parse([...rows]).map((row) => ({
		plugin: `${row.publisher}${PLUGIN_ID_SEPARATOR}${row.name}`,
		version: row.version,
		digest: row.digest,
	}));
}

/**
 * Tells every Worker-Prozess to compare the plugins it loaded with the active
 * ones and with the ones the main process announced as started. Inside a
 * transaction the notification goes out once it commits.
 */
export async function notifyInstalledPluginsChanged(sql: Sql): Promise<void> {
	await sql`SELECT pg_notify(${INSTALLED_PLUGINS_CHANNEL}, '')`;
}

/** The active plugins in `core.plugins`, ordered by ID. */
export async function readActivePlugins(
	sql: SQL,
): Promise<readonly LoadedPlugin[]> {
	return loadedPluginsOf(
		await sql`
			SELECT publisher, name, version, digest FROM core.plugins
			WHERE active ORDER BY publisher, name`,
	);
}

async function readStartedPlugins(sql: SQL): Promise<readonly LoadedPlugin[]> {
	return loadedPluginsOf(
		await sql`
			SELECT publisher, name, version, digest FROM core.started_plugins
			ORDER BY publisher, name`,
	);
}

export function isSamePlugins(
	some: readonly LoadedPlugin[],
	others: readonly LoadedPlugin[],
): boolean {
	return (
		some.length === others.length &&
		some.every(
			(loaded, index) =>
				loaded.plugin === others[index]?.plugin &&
				loaded.version === others[index]?.version &&
				loaded.digest === others[index]?.digest,
		)
	);
}

/**
 * Records, after the main process started, which plugins it started; stamps
 * every pending job of a started plugin with the version it started, so that
 * a Worker-Prozess of that version takes it; and tells the Worker-Prozesse.
 */
export async function announceStartedPlugins(
	sql: SQL,
	started: readonly LoadedPlugin[],
	jobs: JobRegistry,
): Promise<void> {
	const versions = jobs.names().flatMap((name) => {
		const plugin = jobs.pluginOf(name);
		return plugin === null ? [] : [{ name, version: plugin.version }];
	});
	await sql.begin(async (transaction) => {
		await transaction`DELETE FROM core.started_plugins`;
		await transaction`
			INSERT INTO core.started_plugins (publisher, name, version, digest)
			SELECT split_part(started.plugin, ${PLUGIN_ID_SEPARATOR}, 1),
				split_part(started.plugin, ${PLUGIN_ID_SEPARATOR}, 2),
				started.version, started.digest
			FROM jsonb_to_recordset(${JSON.stringify(started)}::text::jsonb)
				AS started (plugin text, version text, digest text)`;
		await transaction`
			UPDATE core.jobs SET plugin_version = loaded.version
			FROM jsonb_to_recordset(${JSON.stringify(versions)}::text::jsonb)
				AS loaded (name text, version text)
			WHERE jobs.state = 'pending'
				AND jobs.name = loaded.name
				AND jobs.plugin_version IS DISTINCT FROM loaded.version`;
		await notifyInstalledPluginsChanged(transaction);
	});
}

export type MainProcessWatchOptions = {
	readonly coreMigrationsDirectory: string;
	readonly logger: Logger;
};

/** What a Worker-Prozess learns about the main process from the database. */
export type MainProcessWatch = {
	/**
	 * Waits until the main process migrated the core schema and started the
	 * active plugins, and returns them; `"stopped"` once `stopSignal` aborts.
	 */
	untilPluginsStarted(
		stopSignal: AbortSignal,
	): Promise<readonly LoadedPlugin[] | "stopped">;
	/**
	 * Calls `changed` with the active plugins once they, or the plugins the
	 * main process announced as started, differ from `loaded`, and only once.
	 * A later call replaces the earlier `changed`.
	 */
	whenActivePluginsDiffer(
		loaded: readonly LoadedPlugin[],
		changed: (active: readonly LoadedPlugin[]) => void,
	): void;
	stop(): Promise<void>;
};

export async function watchMainProcess(
	sql: SQL,
	options: MainProcessWatchOptions,
): Promise<MainProcessWatch> {
	let notified = Promise.withResolvers<void>();
	let checkLoaded = async (): Promise<void> => {};
	const recheck = () => {
		notified.resolve();
		notified = Promise.withResolvers<void>();
		checkLoaded().catch((error: unknown) =>
			options.logger.error("active plugins not checked", {
				error: describeThrown(error),
			}),
		);
	};
	const listening = await sql.listen(
		INSTALLED_PLUGINS_CHANNEL,
		recheck,
		recheck,
	);
	const startedPlugins = async (): Promise<
		readonly LoadedPlugin[] | undefined
	> => {
		if (!(await isCoreSchemaMigrated(sql, options.coreMigrationsDirectory)))
			return undefined;
		const active = await readActivePlugins(sql);
		return isSamePlugins(active, await readStartedPlugins(sql))
			? active
			: undefined;
	};
	return {
		untilPluginsStarted: async (stopSignal) => {
			const stopped = new Promise<"stopped">((resolve) => {
				if (stopSignal.aborted) resolve("stopped");
				stopSignal.addEventListener("abort", () => resolve("stopped"), {
					once: true,
				});
			});
			let hasLogged = false;
			while (!stopSignal.aborted) {
				const next = notified.promise;
				const started = await startedPlugins();
				if (started !== undefined) return started;
				if (!hasLogged)
					options.logger.info(
						"waiting for the main process to start the active plugins",
						{},
					);
				hasLogged = true;
				await Promise.race([next, stopped]);
			}
			return "stopped";
		},
		whenActivePluginsDiffer: (loaded, changed) => {
			let hasChanged = false;
			checkLoaded = async () => {
				if (hasChanged) return;
				const active = await readActivePlugins(sql);
				const started = await readStartedPlugins(sql);
				if (
					hasChanged ||
					(isSamePlugins(active, loaded) && isSamePlugins(started, loaded))
				)
					return;
				hasChanged = true;
				changed(active);
			};
			recheck();
		},
		stop: () => listening.unlisten(),
	};
}
