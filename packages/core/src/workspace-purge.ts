import {
	type CronJobDefinition,
	defineCronJob,
	type JobContext,
	type Sql,
	workspaceDeleted,
} from "@workbench/sdk";
import { z } from "zod";
import { recordEvent } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import { CORE_OWNER_NAME } from "./owner.ts";
import { lastElapsedDeletionAt } from "./workspaces.ts";

export type PurgeLimits = {
	/** The most workspaces one run purges. */
	readonly workspacesPerRun: number;
	/** The most objects one run removes, over all its workspaces. */
	readonly objectsPerRun: number;
};

/** Bounds a run so that it stays well within the time of a job attempt. */
export const PURGE_LIMITS: PurgeLimits = {
	workspacesPerRun: 10,
	objectsPerRun: 10_000,
};

const elapsedWorkspaceRow = z.object({ id: z.string() });

/**
 * Purges every workspace whose trash period has ended: removes its rows from
 * the tables of the core, keeps its audit entries and publishes
 * `core.WorkspaceDeleted` in the same transaction, so a workspace is purged
 * and announced exactly once. A workspace with more objects than one run may
 * remove keeps the rest for the next run.
 */
export function purgeElapsedWorkspaces(
	events: EventRegistry,
	limits: PurgeLimits,
): CronJobDefinition {
	return defineCronJob({
		name: "purgeElapsedWorkspaces",
		schedule: "*/5 * * * *",
		maxAttempts: 3,
		run: async (_job, ctx) => {
			const lastElapsedDeletion = lastElapsedDeletionAt(ctx.now());
			let removableObjects = limits.objectsPerRun;
			for (
				let attempted = 0;
				attempted < limits.workspacesPerRun;
				attempted += 1
			) {
				const workspace = await findElapsedWorkspace(
					ctx.sql,
					lastElapsedDeletion,
				);
				if (workspace === undefined) return;
				const removed = await removeObjects(
					ctx.sql,
					workspace,
					removableObjects,
				);
				removableObjects -= removed;
				if (removableObjects === 0) return;
				await purge(ctx, events, workspace);
			}
		},
	});
}

async function findElapsedWorkspace(
	sql: Sql,
	lastElapsedDeletion: Date,
): Promise<string | undefined> {
	const [found] = z
		.array(elapsedWorkspaceRow)
		.max(1)
		.parse(
			await sql`
				SELECT id FROM core.workspaces
				WHERE deleted_at <= ${lastElapsedDeletion}
				ORDER BY deleted_at, id
				LIMIT 1
				FOR UPDATE SKIP LOCKED`,
		);
	return found?.id;
}

async function removeObjects(
	sql: Sql,
	workspace: string,
	atMost: number,
): Promise<number> {
	const removed = await sql`
		DELETE FROM core.objects
		WHERE (plugin, type, id) IN (
			SELECT plugin, type, id FROM core.objects
			WHERE workspace_id = ${workspace}
			LIMIT ${atMost}
		)
		RETURNING id`;
	return removed.length;
}

async function purge(
	ctx: JobContext,
	events: EventRegistry,
	workspace: string,
): Promise<void> {
	const { sql } = ctx;
	await sql`DELETE FROM core.memberships WHERE workspace_id = ${workspace}`;
	await sql`DELETE FROM core.invitations WHERE workspace_id = ${workspace}`;
	await sql`DELETE FROM core.layouts WHERE workspace_id = ${workspace}`;
	await sql`DELETE FROM core.workspace_layouts WHERE workspace_id = ${workspace}`;
	await sql`DELETE FROM core.workspace_setting_values WHERE workspace_id = ${workspace}`;
	await sql`
		DELETE FROM core.secrets
		WHERE scope = 'workspace' AND holder = ${workspace}::text`;
	await sql`DELETE FROM core.idempotency_keys WHERE workspace_id = ${workspace}`;
	await sql`DELETE FROM core.jobs WHERE workspace_id = ${workspace}`;
	await recordEvent(sql, events, {
		id: ctx.newId(),
		publisher: CORE_OWNER_NAME,
		definition: workspaceDeleted,
		payload: { workspace },
		occurredAt: ctx.now(),
		workspace,
	});
	await sql`DELETE FROM core.workspaces WHERE id = ${workspace}`;
}
