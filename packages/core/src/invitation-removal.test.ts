import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { Secret } from "./config.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { coreJobs } from "./core-jobs.ts";
import { registerEvents } from "./event-registry.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createJobQueue, type JobQueue } from "./job-queue.ts";
import { registerJobs } from "./job-registry.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import { startOperationHarness } from "./testing/operation-harness.ts";
import { pipelineWithoutOperations } from "./testing/pipeline-without-operations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { EVERY_JOB } from "./worker-jobs.ts";

const NOT_STOPPED = new AbortController().signal;

const ONE_HOUR_MS = 3_600_000;

const ONE_DAY_MS = 86_400_000;

const STARTED_AT = new Date("2026-11-28T09:00:30.000Z");

const WORKSPACE = "00000000-0000-4000-8000-00000000aaaa";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type CoreJobs = {
	readonly database: FreshDatabase;
	readonly jobs: JobQueue;
	advanceBy(ms: number): void;
};

async function startCoreJobs(): Promise<CoreJobs> {
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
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
	await database.sql`
		INSERT INTO core.workspaces (id, name, created_at)
		VALUES (${WORKSPACE}, 'Accounts', '2026-01-01T00:00:00.000Z')`;
	let now = STARTED_AT;
	const jobs = createJobQueue({
		sql: database.sql,
		cancellation: database.cancellation,
		share: EVERY_JOB,
		jobs: registerJobs(
			coreJobs(
				registerEvents({ active: [CORE_EVENTS], notActive: [] }),
				{ sources: OFFLINE_SOURCES, secretsKey: testSecretsKey() },
				{ ms: 10_000, setTimer: setSystemTimer },
				logger,
			),
			[],
		),
		hasCoreSchema: () => true,
		now: () => now,
		newId: () => crypto.randomUUID(),
		newJobId: () => crypto.randomUUID(),
		random: () => 0.5,
		runTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline: pipelineWithoutOperations({
			sql: database.sql,
			now: () => now,
			newId: () => crypto.randomUUID(),
			logger,
		}),
		logger,
	});
	await jobs.runDue(NOT_STOPPED);
	return {
		database,
		jobs,
		advanceBy: (ms) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

async function runTheNextHour(core: CoreJobs): Promise<void> {
	core.advanceBy(ONE_HOUR_MS);
	await core.jobs.runDue(NOT_STOPPED);
}

function daysBefore(days: number): Date {
	return new Date(STARTED_AT.getTime() - days * ONE_DAY_MS);
}

function daysAfter(days: number): Date {
	return new Date(STARTED_AT.getTime() + days * ONE_DAY_MS);
}

type StoredInvitation = {
	readonly id: string;
	readonly createdAt: Date;
	readonly expiresAt: Date;
	readonly redeemedAt: Date | null;
	readonly revokedAt: Date | null;
};

async function storeInvitation(
	database: FreshDatabase,
	invitation: StoredInvitation,
): Promise<void> {
	await database.sql`
		INSERT INTO core.invitations (id, token_hash, workspace_id, role, created_at, expires_at, redeemed_at, revoked_at)
		VALUES (${invitation.id}, encode(sha256(${`wbi_${invitation.id}`}::bytea), 'hex'), ${WORKSPACE}, 'editor',
			${invitation.createdAt}, ${invitation.expiresAt}, ${invitation.redeemedAt}, ${invitation.revokedAt})`;
}

async function storedInvitationIds(database: FreshDatabase): Promise<string[]> {
	const rows: { id: string }[] =
		await database.sql`SELECT id FROM core.invitations ORDER BY id`;
	return rows.map((row) => row.id);
}

const INVITATION = "00000000-0000-4000-8000-000000000001";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const FIRST_TEN = { limit: 10, cursor: null };

describe("the cron job removing redeemed, revoked and expired invitations", () => {
	test.each([
		[
			"one that expired more than 30 days ago",
			{ expiresAt: daysBefore(31), redeemedAt: null, revokedAt: null },
		],
		[
			"one redeemed more than 30 days ago",
			{ expiresAt: daysBefore(2), redeemedAt: daysBefore(31), revokedAt: null },
		],
		[
			"one revoked more than 30 days ago",
			{ expiresAt: daysBefore(2), redeemedAt: null, revokedAt: daysBefore(31) },
		],
	])("removes %s", async (_case, ended) => {
		const core = await startCoreJobs();
		await storeInvitation(core.database, {
			id: INVITATION,
			createdAt: daysBefore(32),
			...ended,
		});

		await runTheNextHour(core);

		expect(await storedInvitationIds(core.database)).toEqual([]);
	});

	test.each([
		[
			"one that expired 29 days ago",
			{ expiresAt: daysBefore(29), redeemedAt: null, revokedAt: null },
		],
		[
			"one redeemed 29 days ago",
			{ expiresAt: daysAfter(1), redeemedAt: daysBefore(29), revokedAt: null },
		],
		[
			"one revoked 29 days ago",
			{ expiresAt: daysAfter(1), redeemedAt: null, revokedAt: daysBefore(29) },
		],
		[
			"one still redeemable",
			{ expiresAt: daysAfter(1), redeemedAt: null, revokedAt: null },
		],
	])("keeps %s", async (_case, ended) => {
		const core = await startCoreJobs();
		await storeInvitation(core.database, {
			id: INVITATION,
			createdAt: daysBefore(30),
			...ended,
		});

		await runTheNextHour(core);

		expect(await storedInvitationIds(core.database)).toEqual([INVITATION]);
	});

	test("removes an invitation and keeps the audit entry of its creation", async () => {
		let now = STARTED_AT;
		const harness = await startOperationHarness({
			plugins: [],
			now: () => now,
			instanceAdmins: [ADMIN],
		});
		cleanups.push(() => harness.stop());
		const workspace = await harness.createWorkspace("Accounts", []);
		const callAsAdmin = (operation: string, input: unknown) =>
			harness.call({ actor: ADMIN, workspace: null, operation, input });
		await callAsAdmin("core.createInvitation", {
			workspace,
			role: "editor",
			validDays: 1,
		});
		await harness.runJobs();
		const listedBefore = await callAsAdmin("core.listInvitations", FIRST_TEN);
		now = new Date(STARTED_AT.getTime() + 32 * ONE_DAY_MS);

		await harness.runJobs();

		expect(listedBefore).toMatchObject({
			ok: true,
			output: { invitations: [{ workspace, role: "editor" }] },
		});
		expect(await callAsAdmin("core.listInvitations", FIRST_TEN)).toEqual({
			ok: true,
			output: { invitations: [], nextCursor: null },
		});
		expect(
			await callAsAdmin("core.listInstanceAuditEntries", FIRST_TEN),
		).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: ADMIN,
						operation: "core.createInvitation",
						workspace,
						result: "succeeded",
						role: "editor",
					},
				],
				nextCursor: null,
			},
		});
	});

	test("removes at most 1000 invitations per run and the rest on its next run", async () => {
		const core = await startCoreJobs();
		await core.database.sql`
			INSERT INTO core.invitations (id, token_hash, workspace_id, role, created_at, expires_at)
			SELECT gen_random_uuid(), encode(sha256(n::text::bytea), 'hex'), ${WORKSPACE}, 'editor', ${daysBefore(32)}, ${daysBefore(31)}
			FROM generate_series(1, 1001) AS n`;
		await runTheNextHour(core);
		const leftAfterOneRun = await storedInvitationIds(core.database);

		await runTheNextHour(core);

		expect({
			leftAfterOneRun: leftAfterOneRun.length,
			leftAfterTwoRuns: await storedInvitationIds(core.database),
		}).toEqual({ leftAfterOneRun: 1, leftAfterTwoRuns: [] });
	});
});
