import { afterEach, describe, expect, test } from "bun:test";
import type { OperationContext, Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import {
	objectRegisterOf,
	objectsAfter,
	searchObjectsOperation,
} from "./object-register.ts";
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
		SELECT 'acme/library', 'book', w || '-' || o,
			('00000000-0000-4000-8000-' || lpad(w::text, 12, '0'))::uuid,
			'Volume ' || lpad(o::text, 4, '0')
		FROM generate_series(1, ${WORKSPACES}) AS w, generate_series(1, ${OBJECTS_PER_WORKSPACE}) AS o`;
	await sql`ANALYZE core.objects`;
	return "00000000-0000-4000-8000-000000000007";
}

const CUSTOM_PLANS_BEFORE_A_GENERIC_ONE = 5;

const planRow = z.object({ "QUERY PLAN": z.string() });

function planLinesOf(rows: unknown): string[] {
	return z
		.array(planRow)
		.parse(rows)
		.map((row) => row["QUERY PLAN"]);
}

function withPlaceholders(strings: TemplateStringsArray): string {
	return strings
		.slice(1)
		.reduce(
			(text, next, index) => `${text}$${index + 1}${next}`,
			strings[0] ?? "",
		);
}

function explainingIn(sql: SQL, plan: string[]): Sql {
	return async (strings, ...values) => {
		const rows: unknown = await sql.unsafe(
			`EXPLAIN ${withPlaceholders(strings)}`,
			[...values],
		);
		plan.push(...planLinesOf(rows));
		return [];
	};
}

function literal(value: unknown): string {
	return `'${String(value).replaceAll("'", "''")}'`;
}

function preparedOnOneConnection(transaction: SQL, plan: string[]): Sql {
	let executions = 0;
	return async (strings, ...values) => {
		if (values.length === 0) {
			await transaction.unsafe(withPlaceholders(strings));
			return [];
		}
		if (executions === 0)
			await transaction.unsafe(
				`PREPARE search AS ${withPlaceholders(strings)}`,
			);
		executions += 1;
		const execution = `EXECUTE search (${values.map(literal).join(", ")})`;
		if (executions <= CUSTOM_PLANS_BEFORE_A_GENERIC_ONE) {
			const rows: unknown[] = await transaction.unsafe(execution);
			return rows;
		}
		plan.push(...planLinesOf(await transaction.unsafe(`EXPLAIN ${execution}`)));
		return [];
	};
}

function searchContext(sql: Sql, workspace: string): OperationContext {
	const unused = (): never => {
		throw new Error("the search of the object register does not use this");
	};
	return {
		actor: { kind: "user", id: "00000000-0000-4000-9000-00000000a11c" },
		workspace,
		auth: { requireAccess: unused },
		sql,
		now: unused,
		newId: unused,
		random: unused,
		publish: unused,
		enqueue: unused,
		realtime: { publish: unused, presence: unused },
		collab: { bind: unused },
		readSetting: unused,
		objects: { register: unused, unregister: unused },
		services: unused,
		contributionsTo: unused,
		findSecret: unused,
		exec: unused,
	};
}

const registerReads = z.object({
	primaryKeyEntries: z.coerce.number(),
	tableScans: z.coerce.number(),
});

async function readsOfTheRegister(
	sql: SQL,
): Promise<z.infer<typeof registerReads>> {
	const [reads]: unknown[] = await sql`
		SELECT index.idx_tup_read AS "primaryKeyEntries", tables.seq_scan AS "tableScans"
		FROM pg_stat_user_indexes AS index
		JOIN pg_stat_user_tables AS tables USING (relid)
		WHERE index.schemaname = 'core' AND index.indexrelname = 'objects_pkey'`;
	return registerReads.parse(reads);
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
			VALUES ('acme/library', 'book', '7-1', ${workspace}, 'Again')`;

		await expect(inserted).rejects.toThrow(/duplicate key value/);
	});
});

describe("unregistering from the object register", () => {
	test("finds the objects through the primary key, reading only their entries and never the whole register", async () => {
		const sql = await migratedDatabase();
		const workspace = await seedRegister(sql);
		const before = await readsOfTheRegister(sql);

		await sql.begin(async (transaction) => {
			await transaction`SELECT pg_stat_force_next_flush()`;
			await objectRegisterOf({
				transaction,
				plugin: "acme/library",
				workspace,
				operation: "removeBooks",
				kind: "mutation",
			}).unregister([
				{ type: "book", id: "7-1" },
				{ type: "book", id: "7-2" },
			]);
		});

		expect(await readsOfTheRegister(sql)).toEqual({
			primaryKeyEntries: before.primaryKeyEntries + 2,
			tableScans: before.tableScans,
		});
	});
});

describe("the search of the object register", () => {
	test.each([
		["the first page", null],
		[
			"a page after a cursor",
			{
				title: "Volume 0100",
				id: "7-100",
				plugin: "acme/library",
				type: "book",
			},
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

	test("keeps narrowing the index to the prefix after broad searches on the same connection", async () => {
		const sql = await migratedDatabase();
		const workspace = await seedRegister(sql);
		const broadSearches = Array.from(
			{ length: CUSTOM_PLANS_BEFORE_A_GENERIC_ONE },
			() => "volume",
		);
		const plan: string[] = [];

		await sql.begin(async (transaction) => {
			const ctx = searchContext(
				preparedOnOneConnection(transaction, plan),
				workspace,
			);
			for (const query of [...broadSearches, "volume 01"])
				await searchObjectsOperation.execute(
					{ query, limit: 11, cursor: null },
					ctx,
				);
		});

		expect(plan.join("\n")).toMatch(
			/Index Cond: .*lower\(title\) ~>=~ 'volume 01'.*lower\(title\) ~<~ 'volume 02'/,
		);
	});
});
