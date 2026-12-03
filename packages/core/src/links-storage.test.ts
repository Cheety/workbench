import { afterEach, describe, expect, test } from "bun:test";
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
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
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

/**
 * 20 000 objects in 50 workspaces; each links to the next two of its
 * workspace, once as `cites` and once as `reviews`: 80 000 links.
 */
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

const planRow = z.object({ "QUERY PLAN": z.string() });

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
		plan.push(
			...z
				.array(planRow)
				.parse(rows)
				.map((row) => row["QUERY PLAN"]),
		);
		return [];
	};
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
			const sql = await migratedDatabase();
			await seedLinks(sql);
			const plan: string[] = [];

			await linksAfter(explainingIn(sql, plan), BOOK, after, 11);

			const explained = plan.join("\n");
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
			const sql = await migratedDatabase();
			await seedLinks(sql);
			const plan: string[] = [];

			await backlinksAfter(
				explainingIn(sql, plan),
				{ to: BOOK, linkType: CITES },
				after,
				11,
			);

			const explained = plan.join("\n");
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
		const sql = await migratedDatabase();
		await seedLinks(sql);
		const plan: string[] = [];

		await backlinksAfter(
			explainingIn(sql, plan),
			{ to: BOOK, linkType: null },
			null,
			11,
		);

		const explained = plan.join("\n");
		expect(explained).toMatch(
			/Index (Only )?Scan using links_to_type_idx on links/,
		);
		expect(explained).not.toContain("Seq Scan");
		expect(explained).not.toContain("Sort");
	});
});
