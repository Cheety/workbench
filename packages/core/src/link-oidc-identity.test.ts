import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";

const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;

const COMMAND = new URL("./link-oidc-identity.ts", import.meta.url).pathname;

const PASSWORD = "correct horse battery staple";

const SUBJECT = "248289761001";

const OIDC = {
	OIDC_ISSUER: "https://idp.example/realms/workbench",
	OIDC_CLIENT_ID: "workbench",
	OIDC_CLIENT_SECRET: "s3cr3t-client",
	OIDC_REDIRECT_URL: "https://workbench.example/api/session/oidc/callback",
} as const;

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

async function freshDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
	return database;
}

async function run(
	command: string,
	args: readonly string[],
	env: Record<string, string>,
	stdin: string,
) {
	const spawned = Bun.spawn([process.execPath, command, ...args], {
		env: { PATH: process.env.PATH ?? "", ...env },
		stdin: new TextEncoder().encode(stdin),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		spawned.exited,
		new Response(spawned.stdout).text(),
		new Response(spawned.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

const createdUser = z.object({ user: z.uuid() });

async function createUser(database: FreshDatabase, name: string) {
	const created = await run(
		CREATE_USER,
		["--name", name],
		{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
		`${PASSWORD}\n`,
	);
	return createdUser.parse(JSON.parse(created.stdout)).user;
}

function link(database: FreshDatabase, args: readonly string[]) {
	return run(
		COMMAND,
		args,
		{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY, ...OIDC },
		"",
	);
}

function logEntriesOf(stderr: string): unknown[] {
	return stderr
		.trimEnd()
		.split("\n")
		.map((line): unknown => JSON.parse(line));
}

function notLinkedBecause(reason: string) {
	return expect.objectContaining({
		level: "error",
		message: "oidc identity not linked",
		reason,
	});
}

const linkedIdentity = z.object({
	issuer: z.string(),
	subject: z.string(),
	user_id: z.string(),
});

describe("linking an OIDC identity to a user by command", () => {
	test("links the subject at the configured provider to the user", async () => {
		const database = await freshDatabase();
		const user = await createUser(database, "alice");

		const linked = await link(database, ["--user", user, "--subject", SUBJECT]);

		expect(linked.exitCode).toBe(0);
		expect(JSON.parse(linked.stdout)).toEqual({ user, subject: SUBJECT });
		const rows = await database.sql`
			SELECT issuer, subject, user_id FROM core.oidc_identities`;
		expect(z.array(linkedIdentity).parse(rows)).toEqual([
			{ issuer: OIDC.OIDC_ISSUER, subject: SUBJECT, user_id: user },
		]);
	});

	test("aborts with exit code 1 when another user has the subject already", async () => {
		const database = await freshDatabase();
		const alice = await createUser(database, "alice");
		const bob = await createUser(database, "bob");
		await link(database, ["--user", alice, "--subject", SUBJECT]);

		const linked = await link(database, ["--user", bob, "--subject", SUBJECT]);

		expect(linked.exitCode).toBe(1);
		expect(linked.stdout).toBe("");
		expect(logEntriesOf(linked.stderr)).toContainEqual(
			notLinkedBecause("identity_linked_already"),
		);
	});

	test("reports the subject as linked already when the user has another subject too", async () => {
		const database = await freshDatabase();
		const alice = await createUser(database, "alice");
		const bob = await createUser(database, "bob");
		await link(database, ["--user", bob, "--subject", "1"]);
		await link(database, ["--user", alice, "--subject", SUBJECT]);

		const linked = await link(database, ["--user", bob, "--subject", SUBJECT]);

		expect(linked.exitCode).toBe(1);
		expect(logEntriesOf(linked.stderr)).toContainEqual(
			notLinkedBecause("identity_linked_already"),
		);
	});

	test("aborts with exit code 1 when no user has the ID", async () => {
		const database = await freshDatabase();
		await createUser(database, "alice");

		const linked = await link(database, [
			"--user",
			"00000000-0000-4000-8000-00000000dead",
			"--subject",
			SUBJECT,
		]);

		expect(linked.exitCode).toBe(1);
		expect(logEntriesOf(linked.stderr)).toContainEqual(
			notLinkedBecause("unknown_user"),
		);
	});

	test("aborts with exit code 1 when the instance has no OIDC configuration", async () => {
		const database = await freshDatabase();
		const user = await createUser(database, "alice");

		const linked = await run(
			COMMAND,
			["--user", user, "--subject", SUBJECT],
			{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
			"",
		);

		expect(linked.exitCode).toBe(1);
		expect(logEntriesOf(linked.stderr)).toContainEqual(
			notLinkedBecause("oidc_not_configured"),
		);
	});

	test.each([
		{
			case: "no subject",
			args: ["--user", "00000000-0000-4000-8000-00000000aaaa"],
		},
		{
			case: "a user that is not an ID",
			args: ["--user", "alice", "--subject", SUBJECT],
		},
	])(
		"aborts with exit code 1 and the usage when given $case",
		async ({ args }) => {
			const database = await freshDatabase();

			const linked = await link(database, args);

			expect(linked.exitCode).toBe(1);
			expect(linked.stderr).toContain("usage: link-oidc-identity");
		},
	);
});
