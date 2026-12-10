import type { OperationInvoker } from "./operation-invoker.ts";
import type { Schema } from "./schema.ts";
import type { Sql } from "./sql.ts";
import type { WorkspaceId } from "./workspace-id.ts";

export type JobContext = OperationInvoker & {
	readonly sql: Sql;
	now(): Date;
	newId(): string;
	random(): number;
};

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

export type JobDefinition<Payload> = {
	readonly name: string;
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

export function jobName(
	plugin: string,
	job: { readonly name: string },
): string {
	return `${plugin}${JOB_NAME_SEPARATOR}${job.name}`;
}
