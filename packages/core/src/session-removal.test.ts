import { afterEach, describe, expect, test } from "bun:test";
import { Secret } from "./config.ts";
import { CORE_JOBS } from "./core-jobs.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createJobQueue, type JobQueue } from "./job-queue.ts";
import { registerJobs } from "./job-registry.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NOT_STOPPED = new AbortController().signal;

const ONE_HOUR_MS = 3_600_000;

const STARTED_AT = new Date("2026-11-28T09:00:30.000Z");

const USER = "00000000-0000-4000-8000-00000000cccc";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type CoreJobs = {
	readonly database: FreshDatabase;
	readonly jobs: JobQueue;
	advanceAnHour(): void;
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
			lockRetryDelayMs: () => 0,
			setTimer: setSystemTimer,
			logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		NOT_STOPPED,
	);
	await database.sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${USER}, 'alice', '$argon2id$v=19$m=65536,t=2,p=1$c2FsdA$aGFzaA', '2026-01-01T00:00:00.000Z')`;
	let now = STARTED_AT;
	const jobs = createJobQueue({
		sql: database.sql,
		cancellation: database.cancellation,
		jobs: registerJobs(CORE_JOBS),
		hasCoreSchema: () => true,
		now: () => now,
		newId: () => crypto.randomUUID(),
		newJobId: () => crypto.randomUUID(),
		random: () => 0.5,
		runTimeout: { ms: 10_000, setTimer: setSystemTimer },
		logger,
	});
	await jobs.runDue(NOT_STOPPED);
	return {
		database,
		jobs,
		advanceAnHour: () => {
			now = new Date(now.getTime() + ONE_HOUR_MS);
		},
	};
}

async function runTheNextHour(core: CoreJobs): Promise<void> {
	core.advanceAnHour();
	await core.jobs.runDue(NOT_STOPPED);
}

async function storeSession(
	database: FreshDatabase,
	session: { readonly id: string; readonly expiresAt: string },
): Promise<void> {
	await database.sql`
		INSERT INTO core.sessions (id, user_id, token_hash, created_at, expires_at)
		VALUES (${session.id}, ${USER}, ${new Bun.CryptoHasher("sha256").update(session.id).digest("hex")},
			'2026-11-28T00:00:00.000Z', ${session.expiresAt})`;
}

async function storeThrottle(
	database: FreshDatabase,
	throttle: { readonly name: string; readonly windowStartedAt: string },
): Promise<void> {
	await database.sql`
		INSERT INTO core.login_throttles (name, window_started_at, attempts)
		VALUES (${throttle.name}, ${throttle.windowStartedAt}, 6)`;
}

describe("the cron job removing expired sessions", () => {
	test("removes an expired session and keeps one still valid", async () => {
		const core = await startCoreJobs();
		await storeSession(core.database, {
			id: "00000000-0000-4000-8000-000000000001",
			expiresAt: "2026-11-28T08:59:00.000Z",
		});
		await storeSession(core.database, {
			id: "00000000-0000-4000-8000-000000000002",
			expiresAt: "2026-11-28T11:00:00.000Z",
		});

		await runTheNextHour(core);

		expect(await core.database.sql`SELECT id FROM core.sessions`).toEqual([
			{ id: "00000000-0000-4000-8000-000000000002" },
		]);
	});
});

describe("the cron job removing elapsed login throttles", () => {
	test("removes a throttle whose fifteen minutes have passed and keeps one still running", async () => {
		const core = await startCoreJobs();
		await storeThrottle(core.database, {
			name: "mallory",
			windowStartedAt: "2026-11-28T09:00:00.000Z",
		});
		await storeThrottle(core.database, {
			name: "alice",
			windowStartedAt: "2026-11-28T09:50:00.000Z",
		});

		await runTheNextHour(core);

		expect(
			await core.database.sql`SELECT name FROM core.login_throttles`,
		).toEqual([{ name: "alice" }]);
	});
});
