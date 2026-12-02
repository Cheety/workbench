import { afterEach, describe, expect, test } from "bun:test";
import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { objectsAfter } from "./object-register.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const WORKSPACES = 50;

const OBJECTS_PER_WORKSPACE = 400;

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

async function seedRegister(sql: SQL): Promise<string> {
	await sql`
		INSERT INTO core.workspaces (id, name, created_at)
		SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'Workspace ' || n, now()
		FROM generate_series(1, ${WORKSPACES}) AS n`;
	await sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title)
		SELECT 'library', 'book', w || '-' || o,
			('00000000-0000-4000-8000-' || lpad(w::text, 12, '0'))::uuid,
			'Volume ' || lpad(o::text, 4, '0')
		FROM generate_series(1, ${WORKSPACES}) AS w, generate_series(1, ${OBJECTS_PER_WORKSPACE}) AS o`;
	await sql`ANALYZE core.objects`;
	return "00000000-0000-4000-8000-000000000007";
}

const planRow = z.object({ "QUERY PLAN": z.string() });

/** Runs each statement as `EXPLAIN` of itself, with the same values, and keeps the plan. */
function explainingIn(sql: SQL, plan: string[]): Sql {
	return async (strings, ...values) => {
		const statement = strings
			.slice(1)
			.reduce(
				(text, next, index) => `${text}$${index + 1}${next}`,
				strings[0] ?? "",
			);
		const rows: unknown = await sql.unsafe(`EXPLAIN ${statement}`, [...values]);
		plan.push(
			...z
				.array(planRow)
				.parse(rows)
				.map((row) => row["QUERY PLAN"]),
		);
		return [];
	};
}

describe("the table of the object register", () => {
	test("holds only plugin, type, id, workspace and title of an object", async () => {
		const sql = await migratedDatabase();

		const columns: unknown = await sql`
			SELECT column_name FROM information_schema.columns
			WHERE table_schema = 'core' AND table_name = 'objects'
			ORDER BY column_name`;

		expect(columns).toEqual([
			{ column_name: "id" },
			{ column_name: "plugin" },
			{ column_name: "title" },
			{ column_name: "type" },
			{ column_name: "workspace_id" },
		]);
	});

	test("refuses a second row with the same plugin, type and id", async () => {
		const sql = await migratedDatabase();
		const workspace = await seedRegister(sql);

		const inserted = sql`
			INSERT INTO core.objects (plugin, type, id, workspace_id, title)
			VALUES ('library', 'book', '7-1', ${workspace}, 'Again')`;

		expect(inserted).rejects.toThrow(/duplicate key value/);
	});
});

describe("the search of the object register", () => {
	test.each([
		["the first page", null],
		[
			"a page after a cursor",
			{ title: "Volume 0100", id: "7-100", plugin: "library", type: "book" },
		],
	])(
		"reads %s through the index on workspace and title, never the whole register",
		async (_page, after) => {
			const sql = await migratedDatabase();
			const workspace = await seedRegister(sql);
			const plan: string[] = [];

			await objectsAfter(
				explainingIn(sql, plan),
				{ workspace, query: "volume 01" },
				after,
				11,
			);

			const explained = plan.join("\n");
			expect(explained).toContain(
				"Index Scan using objects_workspace_title_idx",
			);
			expect(explained).toMatch(
				/Index Cond: .*workspace_id = .*lower\(title\) ~>=~ 'volume 01'.*lower\(title\) ~<~ 'volume 02'/,
			);
			expect(explained).not.toContain("Seq Scan");
		},
	);
});
