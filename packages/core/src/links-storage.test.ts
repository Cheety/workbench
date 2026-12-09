import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { backlinksAfter, linksAfter } from "./links.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	createDatabaseTemplate,
	createFreshDatabase,
	type DatabaseTemplate,
	type FreshDatabase,
} from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const WORKSPACES = 50;

const OBJECTS_PER_WORKSPACE = 400;

const CITES = "acme/library.cites";

const REVIEWS = "acme/library.reviews";

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

async function migrate(database: FreshDatabase): Promise<void> {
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
}

async function migratedDatabase(): Promise<SQL> {
	const database = await createFreshDatabase();
	databases.push(database);
	await migrate(database);
	return database.sql;
}

async function seedLinks(sql: SQL): Promise<void> {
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
	await sql`
		INSERT INTO core.links
			(workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id)
		SELECT ('00000000-0000-4000-8000-' || lpad(w::text, 12, '0'))::uuid,
			'acme/library', 'book', w || '-' || o, link_type,
			'acme/library', 'book', w || '-' || ((o + step - 1) % ${OBJECTS_PER_WORKSPACE} + 1)
		FROM generate_series(1, ${WORKSPACES}) AS w,
			generate_series(1, ${OBJECTS_PER_WORKSPACE}) AS o,
			generate_series(1, 2) AS step,
			unnest(ARRAY[${CITES}, ${REVIEWS}]) AS link_type`;
	await sql`ANALYZE core.objects`;
	await sql`ANALYZE core.links`;
}

let seededLinks: DatabaseTemplate | undefined;

// Seeding 80 000 links takes about 2 s on an idle machine and 4 to 7 s under a
// load average of 30 to 45, beyond the 5 s bun gives a hook by default.
const SEEDING_TIMEOUT_MS = 30_000;

beforeAll(async () => {
	seededLinks = await createDatabaseTemplate(async (database) => {
		await migrate(database);
		await seedLinks(database.sql);
	});
}, SEEDING_TIMEOUT_MS);

afterAll(async () => {
	await seededLinks?.drop();
});

async function databaseWithSeededLinks(): Promise<SQL> {
	if (seededLinks === undefined)
		throw new Error("the links were not seeded before the test");
	const database = await seededLinks.createDatabase();
	databases.push(database);
	return database.sql;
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

function literal(value: unknown): string {
	return `'${String(value).replaceAll("'", "''")}'`;
}

function preparedOnOneConnection(transaction: SQL, plan: string[]): Sql {
	let executions = 0;
	return async (strings, ...values) => {
		if (executions === 0)
			await transaction.unsafe(`PREPARE page AS ${withPlaceholders(strings)}`);
		executions += 1;
		const execution = `EXECUTE page (${values.map(literal).join(", ")})`;
		if (executions <= CUSTOM_PLANS_BEFORE_A_GENERIC_ONE) {
			const rows: unknown[] = await transaction.unsafe(execution);
			return rows;
		}
		plan.push(...planLinesOf(await transaction.unsafe(`EXPLAIN ${execution}`)));
		return [];
	};
}

async function planOfARepeatedPage(
	sql: SQL,
	readPage: (sql: Sql) => Promise<readonly unknown[]>,
): Promise<string> {
	const plan: string[] = [];
	await sql.begin(async (transaction) => {
		const prepared = preparedOnOneConnection(transaction, plan);
		for (let read = 0; read <= CUSTOM_PLANS_BEFORE_A_GENERIC_ONE; read += 1)
			await readPage(prepared);
	});
	return plan.join("\n");
}

const BOOK = { plugin: "acme/library", type: "book", id: "7-100" };

const AFTER = {
	linkType: CITES,
	plugin: "acme/library",
	type: "book",
	id: "7-101",
};

describe("the links of an object", () => {
	test.each([
		["the first page", null],
		["a page after a cursor", AFTER],
	])(
		"reads %s through the index on the object the links start at, never the whole table of links",
		async (_page, after) => {
			const sql = await databaseWithSeededLinks();

			const explained = await planOfARepeatedPage(sql, (prepared) =>
				linksAfter(prepared, BOOK, after, 11),
			);

			expect(explained).toMatch(/Index (Only )?Scan using links_pkey on links/);
			expect(explained).toMatch(
				/Index Cond: \(\(from_plugin = .*\) AND \(from_type = .*\) AND \(from_id = .*\)/,
			);
			expect(explained).not.toContain("Seq Scan");
			expect(explained).not.toContain("Sort");
		},
	);
});

describe("the backlinks of an object", () => {
	test.each([
		["the first page", null],
		["a page after a cursor", AFTER],
	])(
		"reads %s of one link type through the index on the object and link type the links point to, never the whole table of links",
		async (_page, after) => {
			const sql = await databaseWithSeededLinks();

			const explained = await planOfARepeatedPage(sql, (prepared) =>
				backlinksAfter(prepared, { to: BOOK, linkType: CITES }, after, 11),
			);

			expect(explained).toMatch(
				/Index (Only )?Scan using links_to_type_idx on links/,
			);
			expect(explained).toMatch(
				/Index Cond: \(\(to_plugin = .*\) AND \(to_type = .*\) AND \(to_id = .*\) AND \(link_type = .*\)/,
			);
			expect(explained).not.toContain("Seq Scan");
			expect(explained).not.toContain("Sort");
		},
	);

	test("reads the backlinks of every link type through the same index", async () => {
		const sql = await databaseWithSeededLinks();

		const explained = await planOfARepeatedPage(sql, (prepared) =>
			backlinksAfter(prepared, { to: BOOK, linkType: null }, null, 11),
		);

		expect(explained).toMatch(
			/Index (Only )?Scan using links_to_type_idx on links/,
		);
		expect(explained).not.toContain("Seq Scan");
		expect(explained).not.toContain("Sort");
	});
});

describe("a link from an object to itself", () => {
	test("cannot be stored", async () => {
		const sql = await migratedDatabase();
		await sql`
			INSERT INTO core.workspaces (id, name, created_at)
			VALUES ('00000000-0000-4000-8000-000000000001', 'Workspace 1', now())`;
		await sql`
			INSERT INTO core.objects (plugin, type, id, workspace_id, title)
			VALUES ('acme/library', 'book', 'dune', '00000000-0000-4000-8000-000000000001', 'Dune')`;

		const stored = sql`
			INSERT INTO core.links
				(workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id)
			VALUES ('00000000-0000-4000-8000-000000000001', 'acme/library', 'book', 'dune', ${CITES}, 'acme/library', 'book', 'dune')`;

		await expect(stored).rejects.toThrow("links_not_self_check");
	});
});
