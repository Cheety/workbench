import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import type { SQL } from "bun";
import { Secret } from "./config.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	createDatabaseTemplate,
	type DatabaseTemplate,
	type FreshDatabase,
} from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const LOWERCASE_UUID = "00000000-0000-4000-8000-000000000001";
const UPPERCASE_UUID = "00000000-0000-4000-8000-0000000000AB";
const WORKSPACE_ID = "00000000-0000-4000-8000-00000000aaaa";

const databases: FreshDatabase[] = [];
let migratedTemplate: DatabaseTemplate | undefined;

beforeAll(async () => {
	migratedTemplate = await createDatabaseTemplate(async (database) => {
		const { logger } = recordingLogger();
		await migrateCoreSchema(
			{
				databaseUrl: new Secret(database.url),
				connectionTimeoutMs: 10_000,
				statementTimeoutMs: 60_000,
				logger,
			},
			CORE_MIGRATIONS_DIRECTORY,
			NOT_STOPPED,
		);
	});
});

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

afterAll(async () => {
	await migratedTemplate?.drop();
});

async function migratedDatabase(): Promise<SQL> {
	if (migratedTemplate === undefined)
		throw new Error("the core schema was not migrated before the test");
	const database = await migratedTemplate.createDatabase();
	databases.push(database);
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
		VALUES (${crypto.randomUUID()}, '2026-01-01T00:00:00Z', 'service_account', ${LOWERCASE_UUID}, 'core.activatePlugin', NULL, ${entry.result}, ${entry.reason}, ${entry.plugin}, ${entry.version}, ${entry.digest})`;
}

type StoredActorEntry = {
	readonly actorKind: string | null;
	readonly actorId: string | null;
	readonly operation: string | null;
	readonly result: "succeeded" | "login_failed";
	readonly loginFailure: string | null;
};

function storeActorEntry(sql: SQL, entry: StoredActorEntry): Promise<unknown> {
	return sql`
		INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, operation, workspace_id, result, login_failure)
		VALUES (${crypto.randomUUID()}, '2026-01-01T00:00:00Z', ${entry.actorKind}, ${entry.actorId}, ${entry.operation}, NULL, ${entry.result}, ${entry.loginFailure})`;
}

type StoredMemberEntry = {
	readonly memberKind: string | null;
	readonly memberId: string | null;
};

function storeMemberEntry(
	sql: SQL,
	entry: StoredMemberEntry,
): Promise<unknown> {
	return sql`
		INSERT INTO core.audit_entries (id, occurred_at, actor_kind, actor_id, operation, workspace_id, result, member_kind, member_id)
		VALUES (${crypto.randomUUID()}, '2026-01-01T00:00:00Z', 'service_account', ${LOWERCASE_UUID}, 'core.revokeMembership', NULL, 'succeeded', ${entry.memberKind}, ${entry.memberId})`;
}

type StoredJobEntry = {
	readonly actorKind: string | null;
	readonly actorId: string | null;
	readonly operation: string | null;
};

async function storeJobEntry(
	sql: SQL,
	entry: StoredJobEntry,
): Promise<unknown> {
	await sql`
		INSERT INTO core.workspaces (id, name, created_at)
		VALUES (${WORKSPACE_ID}, 'Team', '2026-01-01T00:00:00Z')
		ON CONFLICT (id) DO NOTHING`;
	return sql`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at, actor_kind, actor_id, operation)
		VALUES (${crypto.randomUUID()}, 'acme/alpha.run', '{}'::jsonb, ${WORKSPACE_ID}, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ${entry.actorKind}, ${entry.actorId}, ${entry.operation})`;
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

describe("the actor ID an audit entry names", () => {
	test.each([
		{
			name: "a lowercase UUID",
			entry: {
				actorKind: "service_account",
				actorId: LOWERCASE_UUID,
				operation: "core.activatePlugin",
				result: "succeeded",
				loginFailure: null,
			},
		},
		{
			name: "an uppercase UUID",
			entry: {
				actorKind: "service_account",
				actorId: UPPERCASE_UUID,
				operation: "core.activatePlugin",
				result: "succeeded",
				loginFailure: null,
			},
		},
		{
			name: "core",
			entry: {
				actorKind: "service_account",
				actorId: "core",
				operation: "core.purgeElapsedWorkspaces",
				result: "succeeded",
				loginFailure: null,
			},
		},
		{
			name: "no actor on a failed login",
			entry: {
				actorKind: null,
				actorId: null,
				operation: null,
				result: "login_failed",
				loginFailure: "unknown_user",
			},
		},
	] satisfies readonly {
		name: string;
		entry: StoredActorEntry;
	}[])("is stored when the actor ID is $name", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = storeActorEntry(sql, entry);

		await expect(stored).resolves.toBeDefined();
	});

	test.each([
		{ violation: "an empty string", actorId: "" },
		{ violation: "admin", actorId: "admin" },
		{ violation: "Core in mixed case", actorId: "Core" },
		{
			violation: "a UUID with a trailing newline",
			actorId: `${LOWERCASE_UUID}\n`,
		},
	] satisfies readonly {
		violation: string;
		actorId: string;
	}[])("is refused with $violation", async ({ actorId }) => {
		const sql = await migratedDatabase();

		const stored = storeActorEntry(sql, {
			actorKind: "service_account",
			actorId,
			operation: "core.activatePlugin",
			result: "succeeded",
			loginFailure: null,
		});

		await expect(stored).rejects.toThrow("audit_entries_actor_id_check");
	});
});

describe("the member an audit entry names", () => {
	test.each([
		{
			name: "a lowercase UUID",
			entry: { memberKind: "user", memberId: LOWERCASE_UUID },
		},
		{
			name: "an uppercase UUID",
			entry: { memberKind: "service_account", memberId: UPPERCASE_UUID },
		},
		{
			name: "no member",
			entry: { memberKind: null, memberId: null },
		},
	] satisfies readonly {
		name: string;
		entry: StoredMemberEntry;
	}[])("is stored when the member is $name", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = storeMemberEntry(sql, entry);

		await expect(stored).resolves.toBeDefined();
	});

	test.each([
		{
			violation: "a non-UUID string",
			entry: { memberKind: "user", memberId: "alice" },
		},
		{
			violation: "core as the member ID",
			entry: { memberKind: "service_account", memberId: "core" },
		},
		{
			violation: "a member kind without a member ID",
			entry: { memberKind: "user", memberId: null },
		},
		{
			violation: "a member ID without a member kind",
			entry: { memberKind: null, memberId: LOWERCASE_UUID },
		},
	] satisfies readonly {
		violation: string;
		entry: StoredMemberEntry;
	}[])("is refused with $violation", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = storeMemberEntry(sql, entry);

		await expect(stored).rejects.toThrow("audit_entries_member_check");
	});
});

describe("the triggering actor a job row names", () => {
	test.each([
		{
			name: "a lowercase UUID",
			entry: {
				actorKind: "user",
				actorId: LOWERCASE_UUID,
				operation: "acme/alpha.beta",
			},
		},
		{
			name: "an uppercase UUID",
			entry: {
				actorKind: "service_account",
				actorId: UPPERCASE_UUID,
				operation: "acme/alpha.beta",
			},
		},
		{
			name: "no triggering actor",
			entry: { actorKind: null, actorId: null, operation: null },
		},
	] satisfies readonly {
		name: string;
		entry: StoredJobEntry;
	}[])("is stored when the actor is $name", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = storeJobEntry(sql, entry);

		await expect(stored).resolves.toBeDefined();
	});

	test.each([
		{
			violation: "a non-UUID actor ID",
			entry: {
				actorKind: "user",
				actorId: "nobody",
				operation: "acme/alpha.beta",
			},
		},
		{
			violation: "core as the actor ID",
			entry: {
				actorKind: "service_account",
				actorId: "core",
				operation: "acme/alpha.beta",
			},
		},
		{
			violation: "an actor kind without an actor ID",
			entry: {
				actorKind: "user",
				actorId: null,
				operation: "acme/alpha.beta",
			},
		},
		{
			violation: "an actor ID without an actor kind",
			entry: {
				actorKind: null,
				actorId: LOWERCASE_UUID,
				operation: "acme/alpha.beta",
			},
		},
	] satisfies readonly {
		violation: string;
		entry: StoredJobEntry;
	}[])("is refused with $violation", async ({ entry }) => {
		const sql = await migratedDatabase();

		const stored = storeJobEntry(sql, entry);

		await expect(stored).rejects.toThrow("jobs_triggering_actor_check");
	});
});
