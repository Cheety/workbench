import { Secret } from "../config.ts";
import { setSystemTimer } from "../hook-timeout.ts";
import { installBuiltInPluginsOnFirstStart } from "../installed-plugins.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "../schema-migrations.ts";
import type { FreshDatabase } from "./postgres.ts";
import { recordingLogger } from "./recording-logger.ts";

/**
 * Installs the plugins of the built-in sources into the database unless some are installed, and
 * marks exactly the given ones active, as an operator would between two starts. An instance
 * already running keeps the plugins it started with.
 */
export async function markActivePlugins(
	database: FreshDatabase,
	sourcesDirectory: string,
	active: readonly string[],
): Promise<void> {
	const { logger } = recordingLogger();
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			lockRetryDelayMs: () => 0,
			setTimer: setSystemTimer,
			logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		new AbortController().signal,
	);
	await installBuiltInPluginsOnFirstStart(database.sql, {
		sourcesDirectory,
		now: () => new Date(),
		logger,
	});
	await database.sql`
		UPDATE core.plugins
		SET active = publisher || '/' || name IN ${database.sql([...active])}`;
}
