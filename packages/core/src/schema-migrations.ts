import { fileURLToPath } from "node:url";
import type { Sql } from "@workbench/sdk";
import { type ReservedSQL, SQL } from "bun";
import { z } from "zod";
import type { Secret } from "./config.ts";
import {
	describeThrown,
	summarize,
	type ThrownError,
} from "./failure-reason.ts";
import type { Logger } from "./logger.ts";
import {
	MIGRATION_FILE_NAME_PATTERN,
	readMigrations,
} from "./migration-files.ts";
import { quote } from "./quote.ts";
import {
	CORE_SCHEMA,
	SCHEMA_NAME_PATTERN,
	type SchemaName,
} from "./schema-name.ts";

export type Migration = {
	readonly name: string;
	readonly sql: string;
};

export type SchemaMigrations = {
	readonly schema: SchemaName;
	readonly migrations: readonly Migration[];
};

export type SchemaMigrationOutcome =
	| {
			readonly schema: SchemaName;
			readonly migrated: true;
			readonly applied: readonly string[];
	  }
	| {
			readonly schema: SchemaName;
			readonly migrated: false;
			readonly applied: readonly string[];
			readonly detail: string;
			readonly error?: ThrownError;
	  };

export type MigrationRun =
	| {
			readonly stopped: false;
			readonly outcomes: readonly SchemaMigrationOutcome[];
	  }
	| { readonly stopped: true };

export type MigrationRunner = {
	readonly databaseUrl: Secret;
	readonly connectionTimeoutMs: number;
	readonly statementTimeoutMs: number;
	readonly logger: Logger;
};

const MIGRATION_LOCK_KEY = BigInt(
	`0x${Buffer.from("workbenc", "ascii").toString("hex")}`,
);

const STOPPED: MigrationRun = { stopped: true };

export const CORE_MIGRATIONS_DIRECTORY = fileURLToPath(
	new URL("../migrations/", import.meta.url),
);

export type CoreSchemaMigration = "migrated" | "not_migrated" | "stopped";

export async function migrateCoreSchema(
	runner: MigrationRunner,
	migrationsDirectory: string,
	stopSignal: AbortSignal,
): Promise<CoreSchemaMigration> {
	const migrations = await readMigrations(migrationsDirectory);
	const run = await migrateSchemas(
		runner,
		[{ schema: CORE_SCHEMA, migrations }],
		stopSignal,
	);
	if (run.stopped) return "stopped";
	const migrated = run.outcomes.some(
		(outcome) => outcome.schema === CORE_SCHEMA && outcome.migrated,
	);
	return migrated ? "migrated" : "not_migrated";
}

export async function migrateSchemas(
	runner: MigrationRunner,
	schemas: readonly SchemaMigrations[],
	stopSignal: AbortSignal,
): Promise<MigrationRun> {
	const locked = await withMigrationLock(
		runner,
		stopSignal,
		async (connection): Promise<MigrationRun> => {
			await createMigrationsTable(connection);
			const outcomes: SchemaMigrationOutcome[] = [];
			for (const schema of schemas) {
				const outcome = await migrateSchema(
					connection,
					schema,
					runner.logger,
					stopSignal,
				);
				if (outcome === "stopped") return STOPPED;
				outcomes.push(outcome);
			}
			return { stopped: false, outcomes };
		},
	);
	return locked.stopped ? STOPPED : locked.value;
}

/**
 * Checks, without migrating, that every migration of `schemas` is applied: a
 * Worker-Prozess loads plugins only into schemas the main process migrated. A
 * schema with a migration not yet applied is reported as not migrated.
 */
export async function checkSchemas(
	sql: SQL,
	schemas: readonly SchemaMigrations[],
): Promise<MigrationRun> {
	const outcomes: SchemaMigrationOutcome[] = [];
	for (const { schema, migrations } of schemas) {
		const applied = await appliedMigrations(sql, schema);
		const missing = migrations
			.map((migration) => migration.name)
			.filter((name) => !applied.has(name))
			.toSorted(compareNames)[0];
		outcomes.push(
			missing === undefined
				? { schema, migrated: true, applied: [] }
				: {
						schema,
						migrated: false,
						applied: [],
						detail: `migration ${quote(missing)} of schema ${quote(schema)} is not applied; only the main process migrates`,
					},
		);
	}
	return { stopped: false, outcomes };
}

/** Whether the main process applied every migration of the core schema in `migrationsDirectory`. */
export async function isCoreSchemaMigrated(
	sql: SQL,
	migrationsDirectory: string,
): Promise<boolean> {
	const [{ exists }] = migrationsTable.parse([
		...(await sql`SELECT to_regclass('core.migrations') IS NOT NULL AS exists`),
	]);
	if (!exists) return false;
	const run = await checkSchemas(sql, [
		{
			schema: CORE_SCHEMA,
			migrations: await readMigrations(migrationsDirectory),
		},
	]);
	return !run.stopped && run.outcomes.every((outcome) => outcome.migrated);
}

const migrationsTable = z.tuple([z.object({ exists: z.boolean() })]);

export type LockedWork<T> =
	| { readonly stopped: false; readonly value: T }
	| { readonly stopped: true };

export async function withMigrationLock<T>(
	runner: MigrationRunner,
	stopSignal: AbortSignal,
	work: (connection: ReservedSQL) => Promise<T>,
): Promise<LockedWork<T>> {
	if (stopSignal.aborted) return { stopped: true };
	const sql = new SQL(runner.databaseUrl.reveal(), {
		max: 1,
		connectionTimeout: runner.connectionTimeoutMs / 1000,
	});
	try {
		const connection = await sql.reserve();
		try {
			const lock = await acquireLock(connection, runner.logger, stopSignal);
			if (lock === "stopped") return { stopped: true };
			try {
				await connection`SELECT set_config('statement_timeout', ${String(runner.statementTimeoutMs)}, false)`;
				return { stopped: false, value: await work(connection) };
			} finally {
				await releaseLock(connection, runner.logger);
			}
		} finally {
			connection.release();
		}
	} finally {
		await sql.close();
	}
}

export async function waitForMigrationLock(sql: Sql): Promise<void> {
	await sql`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
}

const lockAttemptRow = z.object({ acquired: z.boolean() });

async function acquireLock(
	connection: ReservedSQL,
	logger: Logger,
	stopSignal: AbortSignal,
): Promise<"acquired" | "stopped"> {
	const [attempt] = z
		.tuple([lockAttemptRow])
		.parse(
			await connection`SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) AS acquired`,
		);
	if (attempt.acquired) return "acquired";
	logger.info("migration lock held by another run, waiting", {});
	// The statement timeout bounds migrations, not the wait for another run.
	await connection`SELECT set_config('statement_timeout', '0', false)`;
	const waiting = connection`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY})`;
	const cancel = () => {
		waiting.cancel();
	};
	stopSignal.addEventListener("abort", cancel, { once: true });
	if (stopSignal.aborted) cancel();
	try {
		await waiting;
	} catch (error) {
		if (stopSignal.aborted && isCancelled(error)) return "stopped";
		throw error;
	} finally {
		stopSignal.removeEventListener("abort", cancel);
	}
	// The cancel can lose the race against the grant; the lock is then held.
	if (!stopSignal.aborted) return "acquired";
	await releaseLock(connection, logger);
	return "stopped";
}

const QUERY_CANCELED = "57014";

function isCancelled(error: unknown): boolean {
	if (!(error instanceof SQL.PostgresError)) return false;
	return (
		error.errno === QUERY_CANCELED ||
		error.code === "ERR_POSTGRES_QUERY_CANCELLED"
	);
}

async function releaseLock(
	connection: ReservedSQL,
	logger: Logger,
): Promise<void> {
	try {
		await connection`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY})`;
	} catch (error) {
		logger.warn("migration lock not released", {
			error: describeThrown(error),
		});
	}
}

async function createMigrationsTable(connection: ReservedSQL): Promise<void> {
	await connection.unsafe(`
		CREATE SCHEMA IF NOT EXISTS core;
		CREATE TABLE IF NOT EXISTS core.migrations (
			schema_name text NOT NULL CHECK (schema_name ~ ${stringLiteral(SCHEMA_NAME_PATTERN)}),
			migration text NOT NULL CHECK (migration ~ ${stringLiteral(MIGRATION_FILE_NAME_PATTERN)}),
			applied_at timestamptz NOT NULL DEFAULT now(),
			PRIMARY KEY (schema_name, migration)
		);
	`);
}

function stringLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function migrateSchema(
	connection: ReservedSQL,
	{ schema, migrations }: SchemaMigrations,
	logger: Logger,
	stopSignal: AbortSignal,
): Promise<SchemaMigrationOutcome | "stopped"> {
	await connection.unsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
	const alreadyApplied = await appliedMigrations(connection, schema);
	const pending = migrations
		.filter((migration) => !alreadyApplied.has(migration.name))
		.toSorted((a, b) => compareNames(a.name, b.name));
	const applied: string[] = [];
	for (const migration of pending) {
		if (stopSignal.aborted) return "stopped";
		try {
			await connection.begin(async (transaction) => {
				await transaction.unsafe(`SET LOCAL search_path TO "${schema}"`);
				await transaction.unsafe(migration.sql);
				await transaction`INSERT INTO core.migrations (schema_name, migration) VALUES (${schema}, ${migration.name})`;
			});
		} catch (error) {
			const thrown = describeThrown(error);
			const detail = `migration ${quote(migration.name)} of schema ${quote(schema)} failed (${summarize(thrown)})`;
			logger.error("migration failed", {
				schema,
				migration: migration.name,
				detail,
				error: thrown,
			});
			return {
				schema,
				migrated: false,
				applied,
				detail,
				error: thrown,
			};
		}
		logger.info("migration applied", { schema, migration: migration.name });
		applied.push(migration.name);
	}
	return { schema, migrated: true, applied };
}

const appliedMigrationRow = z.object({ migration: z.string() });

async function appliedMigrations(
	connection: SQL,
	schema: SchemaName,
): Promise<ReadonlySet<string>> {
	const rows = z
		.array(appliedMigrationRow)
		.parse(
			await connection`SELECT migration FROM core.migrations WHERE schema_name = ${schema}`,
		);
	return new Set(rows.map((row) => row.migration));
}

function compareNames(a: string, b: string): number {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}
