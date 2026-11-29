import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { CORE_OPERATIONS } from "./core-operations.ts";
import { registerEvents } from "./event-registry.ts";
import {
	type ComposedInstance,
	composeInstance,
} from "./instance-composition.ts";
import { registerJobs } from "./job-registry.ts";
import { registerOperations } from "./operation-registry.ts";
import { type ManualTimer, manualTimer } from "./testing/manual-timer.ts";
import { PostgresGate } from "./testing/postgres.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function unreachablePostgres(): {
	readonly sql: SQL;
	readonly cancellation: SQL;
} {
	const gate = PostgresGate.create();
	gate.refuse();
	const sql = new SQL(gate.url, { max: 1, connectionTimeout: 1 });
	const cancellation = new SQL(gate.url, { max: 1, connectionTimeout: 1 });
	cleanups.push(async () => {
		await cancellation.close();
		await sql.close();
		gate.close();
	});
	return { sql, cancellation };
}

async function composedWithoutPostgres(
	timer: ManualTimer,
): Promise<{ readonly entries: LogEntry[] }> {
	const { sql, cancellation } = unreachablePostgres();
	const { logger, entries } = recordingLogger();
	const composed: ComposedInstance = await composeInstance({
		sql,
		cancellation,
		instance: {
			operations: registerOperations(CORE_OPERATIONS),
			events: registerEvents({ active: [], notActive: [] }),
			jobs: registerJobs([]),
			hasCoreSchema: () => true,
		},
		config: { pluginHookTimeoutMs: 10_000, instanceAdmins: [], oidc: null },
		now: () => new Date("2026-11-27T09:00:00.000Z"),
		newId: () => "00000000-0000-4000-a000-000000000001",
		random: () => 0.5,
		randomBytes: (length) => new Uint8Array(length),
		oidcFetch: () => Promise.reject(new Error("no OIDC provider configured")),
		setTimer: timer.setTimer,
		logger,
	});
	cleanups.push(async () => {
		await composed.eventDelivery.stop();
		await composed.jobQueue.stop();
	});
	return { entries };
}

describe("an instance whose Postgres does not answer", () => {
	test("tells the operator each second that event delivery and the job queue failed as a whole", async () => {
		const timer = manualTimer();
		const { entries } = await composedWithoutPostgres(timer);

		const firstPollFailed = timer.set();
		timer.expire();
		await firstPollFailed;
		const secondPollFailed = timer.set();
		timer.expire();
		await secondPollFailed;

		expect(entries).toHaveLength(2);
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: "error",
					message: "event delivery failed",
					error: expect.objectContaining({ name: "PostgresError" }),
				}),
				expect.objectContaining({
					level: "error",
					message: "job queue failed",
					error: expect.objectContaining({ name: "PostgresError" }),
				}),
			]),
		);
		expect(new Set(timer.delaysMs)).toEqual(new Set([1_000]));
		expect(timer.pendingCount()).toBe(2);
	});
});
