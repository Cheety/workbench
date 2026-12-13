import { afterEach, describe, expect, test } from "bun:test";
import { Secret } from "./config.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { coreJobs } from "./core-jobs.ts";
import { registerEvents } from "./event-registry.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createJobQueue, type JobQueue } from "./job-queue.ts";
import { registerJobs } from "./job-registry.ts";
import { reserveLoginAttempt } from "./login-throttle.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createSessions, type Sessions } from "./sessions.ts";
import { hashPasswordCheaply } from "./testing/cheap-password-hash.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import { pipelineWithoutOperations } from "./testing/pipeline-without-operations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { createUser } from "./users.ts";
import { EVERY_JOB } from "./worker-jobs.ts";

const NOT_STOPPED = new AbortController().signal;

const ONE_HOUR_MS = 3_600_000;

const FIVE_MINUTES_MS = 300_000;

const STARTED_AT = new Date("2026-11-28T09:00:30.000Z");

const USER_CREATED_AT = new Date("2026-01-01T00:00:00.000Z");

const PASSWORD = "correct horse battery staple";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type CoreJobs = {
	readonly database: FreshDatabase;
	readonly jobs: JobQueue;
	readonly sessions: Sessions;
	advance(ms: number): void;
	logInAt(at: Date): Promise<string>;
	failLoginAt(at: Date): Promise<void>;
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
	await createUser(
		database.sql,
		{ name: "alice", password: new Secret(PASSWORD) },
		{
			now: () => USER_CREATED_AT,
			newId: () => crypto.randomUUID(),
			hashPassword: hashPasswordCheaply,
		},
	);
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
	let sessionsNow = now;
	let issuedSessions = 0;
	const sessions = await createSessions({
		sql: database.sql,
		now: () => sessionsNow,
		newId: () => crypto.randomUUID(),
		newSessionToken: () => {
			issuedSessions += 1;
			return new Secret(`wbs_removal-session-${issuedSessions}`);
		},
	});
	return {
		database,
		jobs,
		sessions,
		advance: (ms) => {
			now = new Date(now.getTime() + ms);
			sessionsNow = now;
		},
		logInAt: async (at) => {
			sessionsNow = at;
			const result = await sessions.logIn(
				{ name: "alice", password: new Secret(PASSWORD) },
				logger,
			);
			sessionsNow = now;
			if (!result.loggedIn) throw new Error(`login refused: ${result.reason}`);
			return result.sessionToken.reveal();
		},
		failLoginAt: async (at) => {
			sessionsNow = at;
			await sessions.logIn(
				{ name: "mallory", password: new Secret(PASSWORD) },
				logger,
			);
			sessionsNow = now;
		},
	};
}

async function runAfter(core: CoreJobs, ms: number): Promise<void> {
	core.advance(ms);
	await core.jobs.runDue(NOT_STOPPED);
}

describe("the cron job removing expired sessions", () => {
	test("removes an expired session and keeps one still valid", async () => {
		const core = await startCoreJobs();
		const expired = await core.logInAt(new Date("2026-11-27T20:59:00.000Z"));
		const valid = await core.logInAt(STARTED_AT);

		await runAfter(core, ONE_HOUR_MS);

		expect({
			expired: await core.sessions.authenticate(expired),
			valid: (await core.sessions.authenticate(valid)).authenticated,
		}).toEqual({
			expired: { authenticated: false, reason: "unknown_session" },
			valid: true,
		});
	});
	test("removes at most 10 000 sessions per run and the rest on its next run", async () => {
		const core = await startCoreJobs();
		await core.database.sql`
			INSERT INTO core.sessions (id, user_id, token_hash, created_at, expires_at)
			SELECT gen_random_uuid(), users.id, encode(sha256(('wbs_' || n)::bytea), 'hex'), '2026-11-27T20:00:00.000Z', '2026-11-28T08:00:00.000Z'
			FROM core.users users, generate_series(1, 10_001) AS n`;
		await runAfter(core, FIVE_MINUTES_MS);
		const [leftAfterOneRun] = await core.database
			.sql`SELECT count(*)::int AS sessions FROM core.sessions`;

		await runAfter(core, FIVE_MINUTES_MS);

		expect({
			leftAfterOneRun,
			leftAfterTwoRuns: await core.database.sql`SELECT id FROM core.sessions`,
		}).toEqual({ leftAfterOneRun: { sessions: 1 }, leftAfterTwoRuns: [] });
	});
});

describe("the cron job removing elapsed login throttles", () => {
	test("removes a throttle whose fifteen minutes have passed and keeps one still running", async () => {
		const core = await startCoreJobs();
		await reserveLoginAttempt(
			core.database.sql,
			"mallory",
			new Date("2026-11-28T09:00:00.000Z"),
		);
		await reserveLoginAttempt(
			core.database.sql,
			"alice",
			new Date("2026-11-28T09:50:00.000Z"),
		);

		await runAfter(core, ONE_HOUR_MS);

		expect(
			await core.database
				.sql`SELECT window_started_at FROM core.login_throttles`,
		).toEqual([{ window_started_at: new Date("2026-11-28T09:50:00.000Z") }]);
	});
});

describe("the cron job removing the audited minutes of failed logins", () => {
	test("removes a minute that is over and keeps the running one, so a failure later in it stays folded", async () => {
		const core = await startCoreJobs();
		await core.failLoginAt(new Date("2026-11-28T08:58:10.000Z"));
		core.advance(ONE_HOUR_MS);
		await core.failLoginAt(new Date("2026-11-28T10:00:10.000Z"));

		await core.jobs.runDue(NOT_STOPPED);

		expect(
			await core.database
				.sql`SELECT minute_started_at FROM core.login_failure_audits`,
		).toEqual([{ minute_started_at: new Date("2026-11-28T10:00:00.000Z") }]);
	});
});
