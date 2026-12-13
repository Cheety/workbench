import { afterEach, describe, expect, test } from "bun:test";
import { Secret } from "./config.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { createUser } from "./users.ts";

const NOT_STOPPED = new AbortController().signal;

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

async function migratedDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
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
	return database;
}

describe("creating a user", () => {
	test("stores the hash its sources make of the password", async () => {
		const database = await migratedDatabase();

		await createUser(
			database.sql,
			{ name: "alice", password: new Secret("correct horse battery staple") },
			{
				now: () => new Date("2026-12-13T09:00:00.000Z"),
				newId: () => "00000000-0000-4000-8000-00000000aaaa",
				hashPassword: (password) =>
					Promise.resolve(`$argon2id$given:${password}`),
			},
		);

		expect(
			await database.sql`SELECT name, password_hash FROM core.users`,
		).toEqual([
			{
				name: "alice",
				password_hash: "$argon2id$given:correct horse battery staple",
			},
		]);
	});
});
