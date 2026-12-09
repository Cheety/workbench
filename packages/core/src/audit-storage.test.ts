import { afterEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

async function migratedDatabase(): Promise<SQL> {
	const database = await createFreshDatabase();
	databases.push(database);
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
		NOT_STOPPED,
	);
	return database.sql;
}

type StoredEntry = {
	readonly result: "succeeded" | "denied";
	readonly reason: string | null;
	readonly plugin: string | null;
	readonly version: string | null;
	readonly digest: string | null;
};

const NAMING_A_PLUGIN: StoredEntry = {
	result: "succeeded",
	reason: null,
	plugin: "acme/notes",
	version: "1.0.0",
	digest: "a".repeat(64),
};

const NAMING_NO_PLUGIN: StoredEntry = {
	...NAMING_A_PLUGIN,
	plugin: null,
	version: null,
	digest: null,
};

function store(sql: SQL, entry: StoredEntry): Promise<unknown> {
	return sql`
		INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, operation, workspace_id, result, reason, subject_plugin, subject_plugin_version, subject_plugin_digest)
		VALUES (${crypto.randomUUID()}, '2026-01-01T00:00:00Z', 'service_account', 'admin', 'core.activatePlugin', NULL, ${entry.result}, ${entry.reason}, ${entry.plugin}, ${entry.version}, ${entry.digest})`;
}

describe("the plugin an audit entry names", () => {
	test.each([
		{ name: "a plugin", entry: NAMING_A_PLUGIN },
		{ name: "no plugin", entry: NAMING_NO_PLUGIN },
	])("is stored when the entry names $name", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = store(sql, entry);

		await expect(stored).resolves.toBeDefined();
	});

	test.each([
		{
			violation: "a plugin ID that is not one",
			entry: { ...NAMING_A_PLUGIN, plugin: "Acme/Notes" },
			constraint: "audit_entries_subject_plugin_check",
		},
		{
			violation: "a plugin ID longer than 55 characters",
			entry: { ...NAMING_A_PLUGIN, plugin: `acme/${"n".repeat(51)}` },
			constraint: "audit_entries_subject_plugin_check",
		},
		{
			violation: "an empty version",
			entry: { ...NAMING_A_PLUGIN, version: "" },
			constraint: "audit_entries_subject_plugin_version_check",
		},
		{
			violation: "a digest that is not 64 hex digits",
			entry: { ...NAMING_A_PLUGIN, digest: "A".repeat(64) },
			constraint: "audit_entries_subject_plugin_digest_check",
		},
		{
			violation: "a plugin without its version",
			entry: { ...NAMING_A_PLUGIN, version: null },
			constraint: "audit_entries_subject_plugin_whole_check",
		},
		{
			violation: "a plugin without its digest",
			entry: { ...NAMING_A_PLUGIN, digest: null },
			constraint: "audit_entries_subject_plugin_whole_check",
		},
		{
			violation: "a version and digest without the plugin",
			entry: { ...NAMING_A_PLUGIN, plugin: null },
			constraint: "audit_entries_subject_plugin_whole_check",
		},
		{
			violation: "a plugin on a denied entry",
			entry: {
				...NAMING_A_PLUGIN,
				result: "denied",
				reason: "not_instance_admin",
			},
			constraint: "audit_entries_subject_plugin_only_succeeded_check",
		},
	] satisfies readonly {
		violation: string;
		entry: StoredEntry;
		constraint: string;
	}[])("is refused with $violation", async ({ entry, constraint }) => {
		const sql = await migratedDatabase();
		const stored = store(sql, entry);

		await expect(stored).rejects.toThrow(constraint);
	});
});
