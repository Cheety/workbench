import { Secret } from "../config.ts";
import { setSystemTimer } from "../hook-timeout.ts";
import { installBuiltInPluginsOnFirstStart } from "../installed-plugins.ts";
import { pluginId, pluginIdParts } from "../plugin-id.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "../schema-migrations.ts";
import type { FreshDatabase } from "./postgres.ts";
import { recordingLogger } from "./recording-logger.ts";

const INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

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
		now: () => INSTALLED_AT,
		logger,
	});
	await database.sql.begin(async (transaction) => {
		await transaction`UPDATE core.plugins SET active = false`;
		for (const id of active) {
			const { publisher, name } = pluginIdParts(pluginId(id));
			await transaction`
				UPDATE core.plugins SET active = true
				WHERE publisher = ${publisher} AND name = ${name}`;
		}
	});
}
