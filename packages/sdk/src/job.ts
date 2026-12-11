import type { OperationInvoker } from "./operation-invoker.ts";
import type { Schema } from "./schema.ts";
import type { Sql } from "./sql.ts";
import type { WorkspaceId } from "./workspace-id.ts";

/**
 * Context of a job attempt. `sql` runs in the attempt's transaction with
 * `search_path` set to the plugin's schema; `random()` returns a number in
 * `[0, 1)`, and `newId()` a UUID. `sql` and `invoke` reject once the run
 * timeout expires.
 */
export type JobContext = OperationInvoker & {
	readonly sql: Sql;
	now(): Date;
	newId(): string;
	random(): number;
};

/**
 * Shared metadata of an enqueued job or due cron job: `name` is the qualified
 * job name `<plugin>.<name>` and `attempt` is 1-based (`1` up to
 * `maxAttempts`).
 */
export type JobAttempt = {
	readonly id: string;
	readonly name: string;
	readonly attempt: number;
};

export type EnqueuedJob<Payload> = JobAttempt & {
	readonly enqueuedAt: Date;
	readonly workspace: WorkspaceId;
	readonly payload: Payload;
};

/**
 * Background work enqueued from a mutation with `ctx.enqueue` and run at least
 * once after commit. `name` is camelCase and unique across the plugin's `jobs`
 * and `cronJobs`; `maxAttempts` is an integer from `1` to `25`. Before each
 * attempt, the core re-verifies that the triggering actor is still active and
 * holds the triggering operation's right in `job.workspace` (otherwise
 * dead-lettering without retry). If `run` throws or exceeds the run timeout,
 * its database writes roll back and the core retries with backoff up to
 * `maxAttempts` before dead-lettering, except when an uncaught
 * `InvokedOperationFailedError` has `kind` `"invalid_input"`, `"conflict"`,
 * `"rejected"`, or `"not_found"` with a `code` other than
 * `"workspace_not_found"`, which dead-letters immediately without retry.
 */
export type JobDefinition<Payload> = {
	readonly name: string;
	/**
	 * Schema of the job's payload. Because the core persists payloads as
	 * Postgres `jsonb` and validates the parsed JSON again on each attempt, the
	 * passed payload and validated output may be nested at most 100 levels
	 * deep, the output must serialize to JSON with only well-formed Unicode
	 * strings and keys free of NUL (`\u0000`) characters and lone surrogates,
	 * and `payload` must accept its own parsed JSON representation without
	 * changing the serialized JSON form; otherwise `ctx.enqueue` throws.
	 */
	readonly payload: Schema<Payload>;
	readonly maxAttempts: number;
	run(job: EnqueuedJob<Payload>, ctx: JobContext): Promise<void>;
};

export function defineJob<Payload>(
	definition: JobDefinition<Payload>,
): JobDefinition<Payload> {
	return definition;
}

export type DueCronJob = JobAttempt & {
	readonly dueAt: Date;
};

/**
 * Scheduled job run at most once per due time (catching up at most 10 missed
 * due times) as the plugin's service account. `name` is camelCase and unique
 * across the plugin's `jobs` and `cronJobs`, `schedule` is a 5-field UTC cron
 * expression (`minute hour day-of-month month day-of-week`) that falls due at
 * least once, and `maxAttempts` is an integer from `1` to `25`. If `run`
 * throws or exceeds the run timeout, its database writes roll back and the
 * core retries with backoff up to `maxAttempts` before dead-lettering, except
 * when an uncaught `InvokedOperationFailedError` has `kind`
 * `"invalid_input"`, `"conflict"`, `"rejected"`, or `"not_found"` with a
 * `code` other than `"workspace_not_found"`, which dead-letters immediately
 * without retry.
 */
export type CronJobDefinition = {
	readonly name: string;
	readonly schedule: string;
	readonly maxAttempts: number;
	run(job: DueCronJob, ctx: JobContext): Promise<void>;
};

export function defineCronJob(
	definition: CronJobDefinition,
): CronJobDefinition {
	return definition;
}

const JOB_NAME_SEPARATOR = ".";

/** The qualified job name `<plugin>.<name>`. */
export function jobName(
	plugin: string,
	job: { readonly name: string },
): string {
	return `${plugin}${JOB_NAME_SEPARATOR}${job.name}`;
}
