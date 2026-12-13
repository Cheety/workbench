import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { Secret } from "./config.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";

const COMMAND = new URL("./create-user.ts", import.meta.url).pathname;

const PASSWORD = "correct horse battery staple";

// The Argon2id cost of production (ADR-0025): 64 MiB, 2 passes, 1 thread.
const PRODUCTION_ARGON2ID_PREFIX = "$argon2id$v=19$m=65536,t=2,p=1$";

const NOT_STOPPED = new AbortController().signal;

// Each run of the command is a child process that migrates the core schema
// and hashes at the Argon2id cost of production. That cost is what these tests
// check, so the cheap test hash cannot stand in. A run takes up to 2 s with
// three busy processes per core; a test gets one budget per run plus one for
// its own fresh database and checks.
const COMMAND_RUN_TIMEOUT_MS = 5_000;

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

async function freshDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
	return database;
}

async function runCommand(
	databaseUrl: string,
	args: readonly string[],
	stdin: string,
) {
	const command = Bun.spawn([process.execPath, COMMAND, ...args], {
		env: {
			PATH: process.env.PATH ?? "",
			DATABASE_URL: databaseUrl,
			SECRETS_KEY: TEST_SECRETS_KEY,
		},
		stdin: new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		command.exited,
		new Response(command.stdout).text(),
		new Response(command.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

const createdUser = z.object({ user: z.uuid() });

const storedUser = z.object({ name: z.string(), password_hash: z.string() });

describe("creating a user by command", () => {
	test(
		"reads the password from standard input and stores only its Argon2id hash",
		async () => {
			const database = await freshDatabase();

			const run = await runCommand(
				database.url,
				["--name", "admin"],
				`${PASSWORD}\n`,
			);

			expect(run.exitCode).toBe(0);
			const { user } = createdUser.parse(JSON.parse(run.stdout));
			const [row] = await database.sql`
			SELECT name, password_hash FROM core.users WHERE id = ${user}`;
			const stored = storedUser.parse(row);
			expect(stored.name).toBe("admin");
			expect(stored.password_hash).toStartWith(PRODUCTION_ARGON2ID_PREFIX);
			expect(
				JSON.stringify(await database.sql`SELECT * FROM core.users`),
			).not.toContain(PASSWORD);
			expect(await Bun.password.verify(PASSWORD, stored.password_hash)).toBe(
				true,
			);
			expect(run.stderr).not.toContain(PASSWORD);
		},
		2 * COMMAND_RUN_TIMEOUT_MS,
	);

	test.each([
		{ case: "a password of 14 characters", password: "a".repeat(14) },
		{ case: "a password of 257 characters", password: "a".repeat(257) },
		{ case: "no password", password: "" },
	])(
		"aborts with exit code 1 and the password rule when given $case",
		async ({ password }) => {
			const database = await freshDatabase();

			const run = await runCommand(
				database.url,
				["--name", "admin"],
				`${password}\n`,
			);

			expect(run.exitCode).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain(
				"the password must have 15 to 256 characters",
			);
		},
	);

	test(
		"aborts with exit code 1 when the name is taken",
		async () => {
			const database = await freshDatabase();
			await runCommand(database.url, ["--name", "admin"], `${PASSWORD}\n`);

			const run = await runCommand(
				database.url,
				["--name", "admin"],
				`another ${PASSWORD}\n`,
			);

			expect(run.exitCode).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain('"message":"user not created"');
			expect(run.stderr).toContain('"reason":"name_taken"');
		},
		3 * COMMAND_RUN_TIMEOUT_MS,
	);

	test.each([
		{ case: "no name", args: [] },
		{ case: "an unknown option", args: ["--name", "admin", "--admin"] },
	])(
		"aborts with exit code 1 and the usage when given $case",
		async ({ args }) => {
			const database = await freshDatabase();

			const run = await runCommand(database.url, args, `${PASSWORD}\n`);

			expect(run.exitCode).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("usage: create-user");
		},
	);

	test("aborts with exit code 1 and the invalid variable, but not its value, when the configuration is invalid", async () => {
		const run = await runCommand(
			"mysql://admin:hunter2@db/workbench",
			["--name", "admin"],
			`${PASSWORD}\n`,
		);

		expect(run.exitCode).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain(
			'"message":"invalid configuration, not creating a user"',
		);
		expect(run.stderr).toContain('"variable":"DATABASE_URL"');
		expect(run.stderr).not.toContain("hunter2");
	});
});

describe("the users table", () => {
	test("refuses a row whose password is not an Argon2id hash", async () => {
		const database = await freshDatabase();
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

		const stored = database.sql`
			INSERT INTO core.users (id, name, password_hash, created_at)
			VALUES ('00000000-0000-4000-8000-00000000bbbb', 'plain', ${PASSWORD}, now())`;

		await expect(stored).rejects.toThrow("users_password_hash_check");
	});
});
