import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	ACTOR_KINDS,
	OVERRIDE_KINDS,
	SECRET_SCOPES,
	START_ROLES,
} from "@workbench/sdk";
import { z } from "zod";
import { DENIAL_REASONS, LOGIN_FAILURES } from "./audit.ts";
import { AUDITED_PLUGIN_DATA } from "./audit-subject.ts";
import { Secret } from "./config.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const checkConstraint = z.object({
	table: z.string(),
	definition: z.string(),
});

// Postgres stores `column IN ('a', 'b')` as `column = ANY (ARRAY['a'::text,
// 'b'::text])` and `NOT IN` as `<> ALL`, also inside a larger condition.
const VALUE_LIST = /(\w+) (= ANY|<> ALL) \(ARRAY\[([^\]]*)\]\)/g;
const VALUE = /'([^']*)'::text/g;

let database: FreshDatabase;

// The sorted values of every value list in a CHECK constraint of the core
// schema, by `table.column IN` or `table.column NOT IN`. A column compared
// with several lists has one entry per list.
let valueLists: ReadonlyMap<string, readonly (readonly string[])[]>;

beforeAll(async () => {
	database = await createFreshDatabase();
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			logger: recordingLogger().logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		NOT_STOPPED,
	);
	const constraints = z.array(checkConstraint).parse(
		await database.sql`
			SELECT class.relname AS table,
				pg_get_constraintdef(constraint_.oid) AS definition
			FROM pg_constraint constraint_
			JOIN pg_class class ON class.oid = constraint_.conrelid
			JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
			WHERE constraint_.contype = 'c' AND namespace.nspname = 'core'
			ORDER BY class.relname, constraint_.conname`,
	);
	const found = new Map<string, string[][]>();
	for (const { table, definition } of constraints)
		for (const [, column, operator, list] of definition.matchAll(VALUE_LIST)) {
			const key = `${table}.${column} ${operator === "= ANY" ? "IN" : "NOT IN"}`;
			const values = Array.from(
				(list ?? "").matchAll(VALUE),
				([, value]) => value ?? "",
			).sort();
			found.set(key, [...(found.get(key) ?? []), values]);
		}
	valueLists = found;
});

afterAll(async () => {
	await database.drop();
});

describe("the CHECK constraints of the migrated core schema", () => {
	test.each([
		["audit_entries.actor_kind IN", ACTOR_KINDS],
		["audit_entries.member_kind IN", ACTOR_KINDS],
		["idempotency_keys.actor_kind IN", ACTOR_KINDS],
		["jobs.actor_kind IN", ACTOR_KINDS],
		["layouts.actor_kind IN", ACTOR_KINDS],
		["memberships.actor_kind IN", ACTOR_KINDS],
		["shortcuts.actor_kind IN", ACTOR_KINDS],
		["user_setting_values.actor_kind IN", ACTOR_KINDS],
		["role_rights.role_name NOT IN", START_ROLES],
		["audit_entries.login_failure IN", LOGIN_FAILURES],
		["login_failure_audits.login_failure IN", LOGIN_FAILURES],
		["audit_entries.reason IN", DENIAL_REASONS],
		["audit_entries.override_kind IN", OVERRIDE_KINDS],
		["override_approvals.kind IN", OVERRIDE_KINDS],
		["audit_entries.subject_plugin_data IN", AUDITED_PLUGIN_DATA],
		["secrets.scope IN", SECRET_SCOPES],
	] as const)(
		"list for %s exactly the values the code knows",
		(column, values) => {
			expect(valueLists.get(column)).toEqual([[...values].sort()]);
		},
	);
});
