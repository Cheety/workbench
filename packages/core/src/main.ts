import { SQL } from "bun";
import { removeEndedStagingDirectories } from "./built-in-sources.ts";
import { loadClientAssets } from "./client-assets.ts";
import {
	type Config,
	InvalidConfigError,
	loadConfigFromEnvironment,
} from "./config.ts";
import { fullJitterBackoff, untilDatabaseReachable } from "./database-wait.ts";
import { describeThrown } from "./failure-reason.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import {
	type BuiltInInstallation,
	installBuiltInPluginsOnFirstStart,
	loadActivePlugins,
	refreshBuiltInPlugins,
} from "./installed-plugins.ts";
import { composeInstance } from "./instance-composition.ts";
import { createInstanceStart } from "./instance-start.ts";
import { startPlugins } from "./kernel.ts";
import { createLogger, type Logger } from "./logger.ts";
import {
	type ArtifactCache,
	type InstanceProcess,
	prepareArtifactCache,
	thisInstanceProcess,
} from "./plugin-cache.ts";
import { deleteDataOfUninstalledPlugins } from "./plugin-data-deletions.ts";
import { providePluginServiceAccounts } from "./plugin-service-accounts.ts";
import { restorePluginSnapshots } from "./plugin-snapshot-restores.ts";
import { takePluginSnapshots } from "./plugin-snapshots.ts";
import { createPostgresCheck } from "./postgres.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
	migrateSchemas,
	withMigrationLock,
} from "./schema-migrations.ts";
import {
	type RunningServer,
	type ServerOptions,
	startServer,
} from "./server.ts";
import { reportFailedStart, shutDownInstance } from "./shutdown.ts";
import { shutDownOnce } from "./shutdown-trigger.ts";
import { sourcesClientOf } from "./sources-client.ts";
import { systemFailureReason } from "./system-error.ts";
import { openStatementCancellation } from "./transaction-deadline.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

const CLOSED_PIPE = "EPIPE";

const DATABASE_RETRY = { baseMs: 250, capMs: 10_000 } as const;

const MIGRATION_CONNECTION_TIMEOUT_MS = 10_000;

const MIGRATION_STATEMENT_TIMEOUT_MS = 60_000;

const OPERATION_CONNECTION_TIMEOUT_S = 10;

const OPERATION_STATEMENT_TIMEOUT_MS = 60_000;

const DATABASE_CLOSE_TIMEOUT_S = 5;

const RESTART_DELAY_MS = 1_000;

const MIGRATION_LOCK_RETRY = { baseMs: 250, capMs: 2_000 } as const;

const now = (): Date => new Date();

const randomBytes = (length: number): Uint8Array =>
	crypto.getRandomValues(new Uint8Array(length));

export type BuiltInPluginsPolicy =
	| "install_on_first_start"
	| "refresh_on_start";

const BUILT_IN_POLICIES: Record<
	BuiltInPluginsPolicy,
	(sql: SQL, installation: BuiltInInstallation) => Promise<void>
> = {
	install_on_first_start: installBuiltInPluginsOnFirstStart,
	refresh_on_start: refreshBuiltInPlugins,
};

function loadConfigOrExit(): Config {
	try {
		return loadConfigFromEnvironment(randomBytes);
	} catch (error) {
		if (!(error instanceof InvalidConfigError)) throw error;
		const logger = createLogger({
			level: "error",
			now,
			write: (line) => process.stderr.write(`${line}\n`),
		});
		logger.error("invalid configuration, not starting", {
			issues: error.issues,
		});
		process.exit(1);
	}
}

function startServerOrExit(options: ServerOptions): RunningServer {
	try {
		return startServer(options);
	} catch (error) {
		options.logger.error("server failed to start", {
			port: options.port,
			reason: systemFailureReason(error),
		});
		process.exit(1);
	}
}

async function prepareArtifactCacheOrExit(
	cacheDirectory: string,
	owner: InstanceProcess,
	logger: Logger,
): Promise<ArtifactCache> {
	try {
		return await prepareArtifactCache(cacheDirectory, owner);
	} catch (error) {
		logger.error("plugin cache unusable", {
			cacheDirectory,
			reason: systemFailureReason(error),
			error: describeThrown(error),
		});
		process.exit(1);
	}
}

// A crashed build leaves its staging directory behind; the instance never
// reads it, and removing it must not keep the instance from starting.
async function removeCrashedBuildsStaging(
	sourcesDirectory: string,
	observer: InstanceProcess,
	logger: Logger,
): Promise<void> {
	try {
		await removeEndedStagingDirectories(sourcesDirectory, observer);
	} catch (error) {
		logger.warn("build staging not removed", {
			directory: sourcesDirectory,
			reason: systemFailureReason(error),
			error: describeThrown(error),
		});
	}
}

export async function runInstance(policy: BuiltInPluginsPolicy): Promise<void> {
	process.stdout.on("error", (error) => {
		if (systemFailureReason(error) !== CLOSED_PIPE) throw error;
	});
	const config = loadConfigOrExit();
	const logger = createLogger({
		level: config.logLevel,
		now,
		write: (line) => process.stdout.write(`${line}\n`),
	});
	const { sourcesDirectory, cacheDirectory } = config.builtInSources;
	const thisProcess = await thisInstanceProcess();
	const cache = await prepareArtifactCacheOrExit(
		cacheDirectory,
		thisProcess,
		logger,
	);
	await removeCrashedBuildsStaging(sourcesDirectory, thisProcess, logger);
	const checkDatabase = createPostgresCheck({
		url: config.databaseUrl,
		timeoutMs: config.readinessTimeoutMs,
		setTimer: setSystemTimer,
	});
	const migrationRunner: MigrationRunner = {
		databaseUrl: config.databaseUrl,
		connectionTimeoutMs: MIGRATION_CONNECTION_TIMEOUT_MS,
		statementTimeoutMs: MIGRATION_STATEMENT_TIMEOUT_MS,
		lockRetryDelayMs: fullJitterBackoff({
			...MIGRATION_LOCK_RETRY,
			random: Math.random,
		}),
		setTimer: setSystemTimer,
		logger,
	};
	const instance = createInstanceStart(
		{
			waitForDatabase: (stopSignal) =>
				untilDatabaseReachable({
					check: checkDatabase,
					retryDelayMs: fullJitterBackoff({
						...DATABASE_RETRY,
						random: Math.random,
					}),
					setTimer: setSystemTimer,
					stopSignal,
					logger,
				}),
			migrateCoreSchema: (stopSignal) =>
				migrateCoreSchema(
					migrationRunner,
					CORE_MIGRATIONS_DIRECTORY,
					stopSignal,
				),
			startPlugins: async (stopSignal) => {
				await deleteDataOfUninstalledPlugins(sql, logger);
				await BUILT_IN_POLICIES[policy](sql, { sourcesDirectory, now, logger });
				const locked = await withMigrationLock(
					migrationRunner,
					stopSignal,
					async (connection) => {
						await restorePluginSnapshots(connection, logger);
						await takePluginSnapshots(connection, { now, logger });
						return loadActivePlugins(sql, cache);
					},
				);
				const { active, plugins } = locked.stopped
					? await loadActivePlugins(sql, cache)
					: locked.value;
				const running = await startPlugins({
					discover: async () => plugins.discovery,
					enabledPlugins: active,
					capabilityProviders: {},
					migrateSchemas: (schemas) =>
						migrateSchemas(migrationRunner, schemas, stopSignal),
					hookTimeout: {
						ms: config.pluginHookTimeoutMs,
						setTimer: setSystemTimer,
					},
					sources: sourcesClientOf({
						fetch: (url, init) => fetch(url, init),
						setTimer: setSystemTimer,
						maxArtifactBytes: config.pluginArtifactMaxBytes,
					}),
					secretsKey: config.secretsKey,
					workbenchVersion: WORKBENCH_VERSION,
					stopSignal,
					logger,
				});
				return { ...running, clients: plugins.clients, files: plugins.files };
			},
			providePluginServiceAccounts: (plugins) =>
				providePluginServiceAccounts(sql, plugins, {
					now,
					newId: () => crypto.randomUUID(),
				}),
		},
		logger,
	);
	const sql = new SQL(config.databaseUrl.reveal(), {
		connectionTimeout: OPERATION_CONNECTION_TIMEOUT_S,
		connection: { statement_timeout: OPERATION_STATEMENT_TIMEOUT_MS },
	});
	const cancellation = openStatementCancellation(
		config.databaseUrl.reveal(),
		OPERATION_STATEMENT_TIMEOUT_MS,
	);
	const client = await loadClientAssets(config.clientDirectory);
	const restart = Promise.withResolvers<void>();
	const { api, eventDelivery, jobQueue, realtime } = await composeInstance({
		sql,
		cancellation,
		instance,
		config,
		pluginClients: instance.pluginClients,
		now,
		newId: () => crypto.randomUUID(),
		random: Math.random,
		randomBytes,
		oidcFetch: (url, init) => fetch(url, init),
		sourceFetch: (url, init) => fetch(url, init),
		setTimer: setSystemTimer,
		restartRequested: () => restart.resolve(),
		logger,
	});
	const server = startServerOrExit({
		port: config.port,
		logger,
		checkDatabase,
		newCorrelationId: () => crypto.randomUUID(),
		startupStatus: instance.status,
		api,
		client,
		pluginFiles: instance.pluginFiles,
	});
	logger.info("server started", { port: server.port });
	if (client === null)
		logger.warn("client bundle missing", { directory: config.clientDirectory });

	const plugins = reportFailedStart(instance.run(), logger);

	shutDownOnce({
		signals: process,
		restartRequested: restart.promise,
		restartDelay: { ms: RESTART_DELAY_MS, setTimer: setSystemTimer },
		logger,
		shutDown: () => {
			void shutDownInstance(
				{
					stopStartingPlugins: instance.stop,
					server,
					eventDelivery,
					jobQueue,
					realtime,
					plugins,
					database: {
						close: async () => {
							await cancellation.close({ timeout: DATABASE_CLOSE_TIMEOUT_S });
							await sql.close({ timeout: DATABASE_CLOSE_TIMEOUT_S });
						},
					},
				},
				logger,
			).then((exitCode) => process.exit(exitCode));
		},
	});
}

if (import.meta.main) await runInstance("install_on_first_start");
