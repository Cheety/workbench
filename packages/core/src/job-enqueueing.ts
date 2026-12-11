import {
	type Actor,
	type JobDefinition,
	jobName,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import type { JobRegistry, RegisteredCronJob } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import { type Owner, ownerName } from "./owner.ts";
import { quote } from "./quote.ts";
import type { ValidationIssue } from "./schema-validation.ts";
import { storedPayloadOf } from "./stored-payload.ts";
import { isInShare, type JobShare } from "./worker-jobs.ts";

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

export type DueCronJobEnqueuerOptions = {
	readonly sql: SQL;
	readonly jobs: JobRegistry;
	readonly share: JobShare;
	readonly newJobId: () => string;
	readonly logger: Logger;
};

const MOST_CAUGHT_UP_DUE_TIMES = 10;

export function dueCronJobEnqueuerOf({
	sql,
	jobs,
	share,
	newJobId,
	logger,
}: DueCronJobEnqueuerOptions): (dueBy: Date) => Promise<void> {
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
