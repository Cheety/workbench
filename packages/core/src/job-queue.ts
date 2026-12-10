import {
	ACTOR_KINDS,
	type Actor,
	InvokedOperationFailedError,
	type JobContext,
	type JobDefinition,
	jobName,
	type OperationFailureKind,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdSchema } from "./actor-id.ts";
import { fullJitterBackoff } from "./database-wait.ts";
import { DAY_MS } from "./durations.ts";
import { describeThrown, type ThrownError } from "./failure-reason.ts";
import type { HookTimeout } from "./hook-timeout.ts";
import {
	getJob,
	type JobRegistry,
	type RegisteredCronJob,
	type RegisteredJob,
} from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import {
	type AttemptTransaction,
	attemptAuditingDenials,
	invokerWithin,
	type NestedCalls,
	type NestedPipeline,
	type Reauthorization,
} from "./operation-invoker.ts";
import { type Owner, ownerName, schemaOf } from "./owner.ts";
import { getPluginServiceAccount } from "./plugin-service-accounts.ts";
import { quote } from "./quote.ts";
import type { ValidationIssue } from "./schema-validation.ts";
import { storedPayloadOf } from "./stored-payload.ts";
import { runInTransactionWithin } from "./transaction-deadline.ts";
import { isInShare, type JobShare, takenJobsOf } from "./worker-jobs.ts";
import { workspaceIdSchema } from "./workspace-id.ts";
import { WORKSPACE_NOT_FOUND } from "./workspace-not-found.ts";

export class UndeclaredJobError extends Error {
	constructor(enqueuer: string, job: string) {
		super(
			`${quote(enqueuer)} enqueued the job ${quote(job)}, which it does not declare among its jobs`,
		);
		this.name = "UndeclaredJobError";
	}
}

export class InvalidJobPayloadError extends Error {
	readonly issues: readonly ValidationIssue[];

	constructor(job: string, issues: readonly ValidationIssue[]) {
		super(
			`the payload of the job ${quote(job)} does not match its payload schema`,
		);
		this.name = "InvalidJobPayloadError";
		this.issues = issues;
	}
}

export type JobTrigger = {
	readonly actor: Actor;
	readonly operation: string;
};

export type JobEnqueueing = {
	readonly id: string;
	readonly owner: Owner;
	readonly definition: JobDefinition<unknown>;
	readonly payload: unknown;
	readonly enqueuedAt: Date;
	readonly workspace: WorkspaceId;
	readonly trigger: JobTrigger | null;
};

export async function enqueueJob(
	transaction: SQL,
	jobs: JobRegistry,
	enqueueing: JobEnqueueing,
): Promise<void> {
	const enqueuer = ownerName(enqueueing.owner);
	const name = jobName(enqueuer, enqueueing.definition);
	const job = jobs.find(name);
	if (job === undefined || job.kind !== "enqueued")
		throw new UndeclaredJobError(enqueuer, name);
	const payload = await storedPayloadOf(
		enqueueing.payload,
		job.validatePayload,
	);
	if (!payload.valid) throw new InvalidJobPayloadError(name, payload.issues);
	const { trigger } = enqueueing;
	await transaction`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at, actor_kind, actor_id, operation, plugin_version)
		VALUES (${enqueueing.id}, ${name}, ${payload.json}::text::jsonb, ${enqueueing.workspace}, ${enqueueing.enqueuedAt}, ${enqueueing.enqueuedAt}, ${trigger?.actor.kind ?? null}, ${trigger?.actor.id ?? null}, ${trigger?.operation ?? null}, ${pluginVersionOf(jobs, name)})`;
}

function pluginVersionOf(jobs: JobRegistry, name: string): string | null {
	return jobs.pluginOf(name)?.version ?? null;
}

export type JobQueueOptions = {
	readonly sql: SQL;
	readonly cancellation: SQL;
	readonly jobs: JobRegistry;
	/** The jobs of `jobs` this process takes from the Job-Queue. */
	readonly share: JobShare;
	readonly hasCoreSchema: () => boolean;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly newJobId: () => string;
	readonly random: () => number;
	readonly runTimeout: HookTimeout;
	readonly pipeline: NestedPipeline;
	readonly logger: Logger;
};

export type JobQueue = {
	runDue(stopSignal: AbortSignal): Promise<void>;
};

const REDELIVERY_BUFFER_MS = 60_000;

const RETRY = { baseMs: 5_000, capMs: 3_600_000 } as const;

const SHORTEST_RETRY_MS = 1;

const MOST_CAUGHT_UP_DUE_TIMES = 10;

const RETENTIONS = [
	{ state: "completed", ms: 7 * DAY_MS },
	{ state: "dead", ms: 30 * DAY_MS },
] as const;

const MOST_REMOVED_PER_RUN = 1_000;

const REMOVAL_INTERVAL_MS = 3_600_000;

const claimedJob = z.object({
	id: z.string(),
	name: z.string(),
	payload: z.unknown(),
	workspace_id: workspaceIdSchema.nullable(),
	due_at: z.date().nullable(),
	enqueued_at: z.date(),
	attempts: z.number(),
	actor_kind: z.enum(ACTOR_KINDS).nullable(),
	actor_id: actorIdSchema.nullable(),
	operation: z.string().nullable(),
});

type ClaimedJob = z.infer<typeof claimedJob>;

const enqueuedDetails = z.object({ workspace_id: workspaceIdSchema });

const cronDetails = z.object({ due_at: z.date() });

type JobFailure =
	| { readonly reason: "run_threw"; readonly error: ThrownError }
	| { readonly reason: "run_timed_out"; readonly timeoutMs: number }
	| {
			readonly reason: "invalid_payload";
			readonly issues: readonly ValidationIssue[];
	  }
	| { readonly reason: "attempt_failed"; readonly error: ThrownError }
	| { readonly reason: "attempt_lost" }
	| { readonly reason: "access_denied"; readonly code: string }
	| {
			readonly reason: "invoked_operation_failed";
			readonly operation: string;
			readonly code: string;
			readonly kind: OperationFailureKind;
	  };

const IS_RETRIED: Record<
	Exclude<JobFailure["reason"], "invoked_operation_failed">,
	boolean
> = {
	run_threw: true,
	run_timed_out: true,
	invalid_payload: false,
	attempt_failed: true,
	attempt_lost: false,
	access_denied: false,
};

const IS_INVOKED_OPERATION_RETRIED: Record<OperationFailureKind, boolean> = {
	forbidden: true,
	internal: true,
	invalid_input: false,
	not_found: false,
	conflict: false,
	rejected: false,
};

function isRetried(failure: JobFailure): boolean {
	if (failure.reason !== "invoked_operation_failed")
		return IS_RETRIED[failure.reason];
	return (
		failure.code === WORKSPACE_NOT_FOUND.code ||
		IS_INVOKED_OPERATION_RETRIED[failure.kind]
	);
}

type AttemptOutcome =
	| { readonly outcome: "completed" }
	| {
			readonly outcome: "postponed";
			readonly failure: JobFailure;
			readonly retryInMs: number;
	  }
	| { readonly outcome: "dead_lettered"; readonly failure: JobFailure }
	| { readonly outcome: "settled_elsewhere" };

const SETTLED_ELSEWHERE: AttemptOutcome = { outcome: "settled_elsewhere" };

class SettledElsewhereError extends Error {
	constructor() {
		super("another attempt settled the job before this one completed it");
		this.name = "SettledElsewhereError";
	}
}

class JobFailedError extends Error {
	readonly failure: JobFailure;

	constructor(failure: JobFailure) {
		super(`the job did not complete (${failure.reason})`);
		this.name = "JobFailedError";
		this.failure = failure;
	}

	static causedBy(failure: JobFailure, cause: unknown): JobFailedError {
		const error = new JobFailedError(failure);
		Object.defineProperty(error, "cause", { value: cause });
		return error;
	}
}

type AttemptOptions = JobQueueOptions & {
	readonly retryDelayMs: (attempt: number) => number;
};

export function createJobQueue(options: JobQueueOptions): JobQueue {
	const attemptOptions: AttemptOptions = {
		...options,
		retryDelayMs: fullJitterBackoff({ ...RETRY, random: options.random }),
	};
	const enqueueDueCronJobs = dueCronJobEnqueuerOf(options);
	const removeExpiredJobs = expiredJobRemoverOf(options);
	return {
		runDue: async (stopSignal) => {
			if (!options.hasCoreSchema()) return;
			const dueBy = options.now();
			await enqueueDueCronJobs(dueBy);
			while (!stopSignal.aborted) {
				const claimed = await claimNext(options, dueBy);
				if (claimed === undefined) {
					await removeExpiredJobs(dueBy);
					return;
				}
				await attemptOrGiveUp(
					claimed,
					getJob(options.jobs, claimed.name),
					attemptOptions,
				);
			}
		},
	};
}

function dueCronJobEnqueuerOf({
	sql,
	jobs,
	share,
	newJobId,
	logger,
}: Pick<JobQueueOptions, "sql" | "jobs" | "share" | "newJobId" | "logger">): (
	dueBy: Date,
) => Promise<void> {
	const enqueuedDue = new Map<string, number>();
	const isEnqueuedBeyond = (job: RegisteredCronJob, dueBy: Date): boolean => {
		const due = enqueuedDue.get(job.name);
		return due !== undefined && due > dueBy.getTime();
	};
	return async (dueBy) => {
		for (const job of jobs.cronJobs()) {
			if (!isInShare(share, jobs.pluginOf(job.name))) continue;
			if (isEnqueuedBeyond(job, dueBy)) continue;
			const next = job.schedule.nextAfter(dueBy);
			const missed = await missedDueTimesOf(sql, job, dueBy);
			const dueTimes = [...missed.caughtUp, next];
			await sql`
				INSERT INTO core.jobs (id, name, due_at, enqueued_at, next_attempt_at, plugin_version)
				SELECT due.id, ${job.name}, due.at::timestamptz, ${dueBy}, due.at::timestamptz, ${pluginVersionOf(jobs, job.name)}
				FROM unnest(
					${sql.array(
						dueTimes.map(() => newJobId()),
						"UUID",
					)}::uuid[],
					${sql.array(
						dueTimes.map((dueAt) => dueAt.toISOString()),
						"TEXT",
					)}::text[]
				) AS due (id, at)
				ON CONFLICT (name, due_at) DO NOTHING`;
			enqueuedDue.set(job.name, next.getTime());
			if (missed.skippedAfter !== undefined)
				logger.warn("cron due times skipped", {
					job: job.name,
					latestEnqueuedDueAt: missed.skippedAfter,
					oldestCaughtUpDueAt: missed.caughtUp[0],
				});
		}
	};
}

function expiredJobRemoverOf({
	sql,
	logger,
}: Pick<JobQueueOptions, "sql" | "logger">): (now: Date) => Promise<void> {
	let restsUntil = Number.NEGATIVE_INFINITY;
	return async (now) => {
		if (now.getTime() < restsUntil) return;
		let removed = 0;
		for (const retention of RETENTIONS)
			removed += await removeSettled(sql, {
				state: retention.state,
				settledBy: new Date(now.getTime() - retention.ms),
				atMost: MOST_REMOVED_PER_RUN - removed,
			});
		if (removed < MOST_REMOVED_PER_RUN)
			restsUntil = now.getTime() + REMOVAL_INTERVAL_MS;
		if (removed > 0) logger.debug("settled jobs removed", { removed });
	};
}

type ExpiredJobs = {
	readonly state: (typeof RETENTIONS)[number]["state"];
	readonly settledBy: Date;
	readonly atMost: number;
};

async function removeSettled(sql: SQL, expired: ExpiredJobs): Promise<number> {
	const removed: unknown[] = await sql`
		DELETE FROM core.jobs
		WHERE id = ANY(ARRAY(
			SELECT id FROM core.jobs AS settled
			WHERE state = ${expired.state}
				AND settled_at <= ${expired.settledBy}
				AND (
					due_at IS NULL
					OR due_at < (
						SELECT max(due_at) FROM core.jobs AS latest
						WHERE latest.name = settled.name
					)
				)
			ORDER BY settled_at
			LIMIT ${expired.atMost}
			FOR UPDATE OF settled SKIP LOCKED
		))
		RETURNING id`;
	return removed.length;
}

const latestDueTime = z.object({ latest: z.date().nullable() });

type MissedDueTimes = {
	readonly caughtUp: readonly Date[];
	readonly skippedAfter: Date | undefined;
};

async function missedDueTimesOf(
	sql: SQL,
	job: RegisteredCronJob,
	dueBy: Date,
): Promise<MissedDueTimes> {
	const [row]: unknown[] = await sql`
		SELECT max(due_at) AS latest FROM core.jobs WHERE name = ${job.name}`;
	const { latest } = latestDueTime.parse(row);
	if (latest === null) return { caughtUp: [], skippedAfter: undefined };
	const missed: Date[] = [];
	let due = job.schedule.latestUpTo(dueBy);
	while (due > latest && missed.length < MOST_CAUGHT_UP_DUE_TIMES) {
		missed.push(due);
		due = job.schedule.latestUpTo(new Date(due.getTime() - 1));
	}
	return {
		caughtUp: missed.toReversed(),
		skippedAfter: due > latest ? latest : undefined,
	};
}

async function claimNext(
	{
		sql,
		jobs,
		share,
		now,
		runTimeout,
	}: Pick<JobQueueOptions, "sql" | "jobs" | "share" | "now" | "runTimeout">,
	dueBy: Date,
): Promise<ClaimedJob | undefined> {
	const claimedAt = now();
	const redeliverAt = new Date(
		claimedAt.getTime() + runTimeout.ms + REDELIVERY_BUFFER_MS,
	);
	const [row]: unknown[] = await sql`
		UPDATE core.jobs
		SET attempts = attempts + 1, next_attempt_at = ${redeliverAt}
		WHERE id = (
			SELECT job.id FROM core.jobs AS job
			WHERE job.state = 'pending'
				AND job.next_attempt_at <= ${dueBy}
				AND EXISTS (
					SELECT FROM jsonb_to_recordset(${JSON.stringify(takenJobsOf(jobs, share))}::text::jsonb)
						AS taken (name text, version text)
					WHERE taken.name = job.name
						AND (taken.version IS NULL OR taken.version = job.plugin_version)
				)
				AND NOT EXISTS (
					SELECT FROM core.workspaces trashed
					WHERE trashed.id = job.workspace_id AND trashed.deleted_at IS NOT NULL
				)
			ORDER BY job.next_attempt_at, job.id
			LIMIT 1
			FOR UPDATE SKIP LOCKED
		)
		RETURNING id, name, payload, workspace_id, due_at, enqueued_at, attempts, actor_kind, actor_id, operation`;
	return row === undefined ? undefined : claimedJob.parse(row);
}

async function attemptOrGiveUp(
	claimed: ClaimedJob,
	job: RegisteredJob,
	options: AttemptOptions,
): Promise<void> {
	if (claimed.attempts <= job.maxAttempts) {
		report(claimed, await runAttempt(claimed, job, options), options);
		return;
	}
	const lastAttempted = { ...claimed, attempts: job.maxAttempts };
	const outcome = await deadLetter(
		options.sql,
		claimed,
		{ reason: "attempt_lost" },
		{ at: options.now(), attempts: lastAttempted.attempts },
	);
	report(lastAttempted, outcome, options);
}

async function runAttempt(
	claimed: ClaimedJob,
	job: RegisteredJob,
	options: AttemptOptions,
): Promise<AttemptOutcome> {
	return attemptAuditingDenials(
		options.pipeline,
		loggerOf(claimed, options),
		(calls) => attemptAndSettle(calls, claimed, job, options),
	);
}

async function attemptAndSettle(
	calls: NestedCalls,
	claimed: ClaimedJob,
	job: RegisteredJob,
	options: AttemptOptions,
): Promise<AttemptOutcome> {
	try {
		await options.sql.begin(async (transaction) => {
			await run({ transaction, calls }, claimed, job, options);
			await complete(transaction, claimed, options.now());
		});
	} catch (error) {
		if (error instanceof SettledElsewhereError) return SETTLED_ELSEWHERE;
		return settleFailed(
			claimed,
			job,
			error instanceof JobFailedError
				? error.failure
				: { reason: "attempt_failed", error: describeThrown(error) },
			options,
		);
	}
	calls.committed();
	return { outcome: "completed" };
}

async function run(
	{ transaction, calls }: AttemptTransaction,
	claimed: ClaimedJob,
	job: RegisteredJob,
	options: Pick<
		JobQueueOptions,
		"now" | "newId" | "random" | "runTimeout" | "cancellation" | "logger"
	>,
): Promise<void> {
	await transaction.unsafe(`SET LOCAL search_path TO "${schemaOf(job.owner)}"`);
	const outcome = await runInTransactionWithin(
		transaction,
		async ({ sql, expired }) => {
			const actor = await reauthorizedActorOf(
				{ transaction, calls },
				claimed,
				job,
			);
			const call = await callOf(job, claimed);
			if (expired.aborted) return;
			const invoke = invokerWithin(calls, {
				transaction,
				actor,
				correlationId: claimed.id,
				expired,
			});
			await callRun(call, contextOf(sql, invoke, options));
		},
		{
			timeout: options.runTimeout,
			cancellation: options.cancellation,
			logger: loggerOf(claimed, options),
		},
	);
	if (outcome === "timed_out")
		throw new JobFailedError({
			reason: "run_timed_out",
			timeoutMs: options.runTimeout.ms,
		});
}

async function reauthorizedActorOf(
	{ transaction, calls }: AttemptTransaction,
	claimed: ClaimedJob,
	job: RegisteredJob,
): Promise<() => Promise<Actor>> {
	const trigger = triggerOf(claimed);
	if (trigger === null)
		return () => getPluginServiceAccount(transaction, job.owner);
	const authorized = await calls.authorizeWithin(transaction, trigger);
	if (!authorized.ok)
		throw new JobFailedError({
			reason: "access_denied",
			code: authorized.failure.code,
		});
	return async () => trigger.actor;
}

class IncompleteJobTriggerError extends Error {
	constructor(job: string) {
		super(
			`the job ${quote(job)} names a triggering actor without its operation or workspace`,
		);
		this.name = "IncompleteJobTriggerError";
	}
}

function triggerOf(claimed: ClaimedJob): Reauthorization | null {
	const { actor_kind, actor_id, operation, workspace_id } = claimed;
	if (actor_kind === null && actor_id === null && operation === null)
		return null;
	if (
		actor_kind === null ||
		actor_id === null ||
		operation === null ||
		workspace_id === null
	)
		throw new IncompleteJobTriggerError(claimed.id);
	return {
		actor: { kind: actor_kind, id: actor_id },
		operation,
		workspace: workspace_id,
	};
}

type RunCall = (ctx: JobContext) => Promise<void>;

async function callOf(
	job: RegisteredJob,
	claimed: ClaimedJob,
): Promise<RunCall> {
	const identity = {
		id: claimed.id,
		name: claimed.name,
		attempt: claimed.attempts,
	};
	switch (job.kind) {
		case "enqueued": {
			const payload = await job.validatePayload(claimed.payload);
			if (!payload.valid)
				throw new JobFailedError({
					reason: "invalid_payload",
					issues: payload.issues,
				});
			const { workspace_id } = enqueuedDetails.parse(claimed);
			return (ctx) =>
				job.run(
					{
						...identity,
						enqueuedAt: claimed.enqueued_at,
						workspace: workspace_id,
						payload: payload.value,
					},
					ctx,
				);
		}
		case "cron": {
			const { due_at } = cronDetails.parse(claimed);
			return (ctx) => job.run({ ...identity, dueAt: due_at }, ctx);
		}
	}
}

async function callRun(call: RunCall, ctx: JobContext): Promise<void> {
	try {
		await call(ctx);
	} catch (error) {
		throw JobFailedError.causedBy(
			error instanceof InvokedOperationFailedError
				? {
						reason: "invoked_operation_failed",
						operation: error.operation,
						code: error.code,
						kind: error.kind,
					}
				: { reason: "run_threw", error: describeThrown(error) },
			error,
		);
	}
}

async function complete(
	transaction: SQL,
	claimed: ClaimedJob,
	completedAt: Date,
): Promise<void> {
	const isCompleted = await updateIfStillClaimed(
		transaction,
		claimed,
		transaction`state = 'completed', settled_at = ${completedAt}`,
	);
	if (!isCompleted) throw new SettledElsewhereError();
}

async function updateIfStillClaimed(
	sql: SQL,
	claimed: ClaimedJob,
	assignments: SQL.Query<unknown>,
): Promise<boolean> {
	const updated: unknown[] = await sql`
		UPDATE core.jobs SET ${assignments}
		WHERE id = ${claimed.id}
			AND state = 'pending'
			AND attempts = ${claimed.attempts}
		RETURNING id`;
	return updated.length > 0;
}

function settleFailed(
	claimed: ClaimedJob,
	job: RegisteredJob,
	failure: JobFailure,
	options: AttemptOptions,
): Promise<AttemptOutcome> {
	const now = options.now();
	if (!isRetried(failure) || claimed.attempts >= job.maxAttempts)
		return deadLetter(options.sql, claimed, failure, {
			at: now,
			attempts: claimed.attempts,
		});
	const retryInMs = Math.max(
		SHORTEST_RETRY_MS,
		options.retryDelayMs(claimed.attempts - 1),
	);
	return postpone(options.sql, claimed, failure, {
		at: new Date(now.getTime() + retryInMs),
		inMs: retryInMs,
	});
}

type Retry = {
	readonly at: Date;
	readonly inMs: number;
};

async function postpone(
	sql: SQL,
	claimed: ClaimedJob,
	failure: JobFailure,
	retry: Retry,
): Promise<AttemptOutcome> {
	const isPostponed = await updateIfStillClaimed(
		sql,
		claimed,
		sql`next_attempt_at = ${retry.at}, failure_reason = ${failure.reason}`,
	);
	return isPostponed
		? { outcome: "postponed", failure, retryInMs: retry.inMs }
		: SETTLED_ELSEWHERE;
}

type Death = {
	readonly at: Date;
	readonly attempts: number;
};

async function deadLetter(
	sql: SQL,
	claimed: ClaimedJob,
	failure: JobFailure,
	death: Death,
): Promise<AttemptOutcome> {
	const isDead = await updateIfStillClaimed(
		sql,
		claimed,
		sql`
			state = 'dead',
			settled_at = ${death.at},
			attempts = ${death.attempts},
			failure_reason = ${failure.reason}`,
	);
	return isDead ? { outcome: "dead_lettered", failure } : SETTLED_ELSEWHERE;
}

function loggerOf(
	claimed: ClaimedJob,
	{ logger }: Pick<JobQueueOptions, "logger">,
): Logger {
	return logger.with({
		jobId: claimed.id,
		job: claimed.name,
		attempt: claimed.attempts,
	});
}

function report(
	claimed: ClaimedJob,
	settled: AttemptOutcome,
	{ logger }: Pick<JobQueueOptions, "logger">,
): void {
	const jobLogger = loggerOf(claimed, { logger });
	switch (settled.outcome) {
		case "completed":
			jobLogger.debug("job completed", {});
			return;
		case "postponed":
			jobLogger.error("job failed", {
				...settled.failure,
				retryInMs: settled.retryInMs,
			});
			return;
		case "dead_lettered":
			jobLogger.error("job dead-lettered", settled.failure);
			return;
		case "settled_elsewhere":
			return;
	}
}

function contextOf(
	sql: Sql,
	invoke: JobContext["invoke"],
	sources: Pick<JobQueueOptions, "now" | "newId" | "random">,
): JobContext {
	return {
		sql,
		invoke,
		now: sources.now,
		newId: sources.newId,
		random: sources.random,
	};
}
