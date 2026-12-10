import {
	type Actor,
	actorId,
	type CronJobDefinition,
	defineCronJob,
	type JobContext,
	jobName,
	type Sql,
	type WorkspaceId,
	workspaceDeleted,
} from "@workbench/sdk";
import { z } from "zod";
import { recordAuditEntry } from "./audit.ts";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { recordEvent } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import { describeThrown } from "./failure-reason.ts";
import type { Logger } from "./logger.ts";
import { CORE_OWNER_NAME } from "./owner.ts";
import { workspaceIdSchema } from "./workspace-id.ts";
import { lastElapsedDeletionAt } from "./workspaces.ts";

export type PurgeLimits = {
	readonly workspacesPerRun: number;
	readonly rowsPerRun: number;
};

export const PURGE_LIMITS: PurgeLimits = {
	workspacesPerRun: 10,
	rowsPerRun: 10_000,
};

const PURGE_JOB_NAME = "purgeElapsedWorkspaces";

const CORE_ACTOR: Actor = {
	kind: "service_account",
	id: actorId(CORE_OWNER_NAME),
};

const elapsedWorkspaceRow = z.object({ id: workspaceIdSchema });

export type WorkspacePurge = {
	readonly events: EventRegistry;
	readonly limits: PurgeLimits;
	readonly logger: Logger;
};

export function purgeElapsedWorkspaces({
	events,
	limits,
	logger,
}: WorkspacePurge): CronJobDefinition {
	return defineCronJob({
		name: PURGE_JOB_NAME,
		schedule: "*/5 * * * *",
		maxAttempts: 3,
		run: async (_job, ctx) => {
			const lastElapsedDeletion = lastElapsedDeletionAt(ctx.now());
			const failed: string[] = [];
			let removableRows = limits.rowsPerRun;
			for (
				let attempted = 0;
				attempted < limits.workspacesPerRun;
				attempted += 1
			) {
				const workspace = await findElapsedWorkspace(ctx.sql, {
					lastElapsedDeletion,
					failed,
				});
				if (workspace === undefined) return;
				const outcome = await purgeOnItsOwn(ctx, events, {
					workspace,
					atMost: removableRows,
				});
				switch (outcome.kind) {
					case "failed":
						logger.error("workspace not purged", {
							job: jobName(CORE_OWNER_NAME, { name: PURGE_JOB_NAME }),
							workspace,
							error: describeThrown(outcome.error),
						});
						failed.push(workspace);
						break;
					case "unfinished":
						return;
					case "purged":
						removableRows -= outcome.removed;
				}
			}
		},
	});
}

type PurgeOutcome =
	| { readonly kind: "purged"; readonly removed: number }
	| { readonly kind: "unfinished" }
	| { readonly kind: "failed"; readonly error: unknown };

async function purgeOnItsOwn(
	ctx: JobContext,
	events: EventRegistry,
	{
		workspace,
		atMost,
	}: { readonly workspace: WorkspaceId; readonly atMost: number },
): Promise<PurgeOutcome> {
	const { sql } = ctx;
	await sql`SAVEPOINT workspace_purge`;
	try {
		const removal = await removeRows(sql, workspace, atMost);
		if (removal.isComplete) await purge(ctx, events, workspace);
		await sql`RELEASE SAVEPOINT workspace_purge`;
		return removal.isComplete
			? { kind: "purged", removed: removal.removed }
			: { kind: "unfinished" };
	} catch (error) {
		await sql`ROLLBACK TO SAVEPOINT workspace_purge`;
		await sql`RELEASE SAVEPOINT workspace_purge`;
		return { kind: "failed", error };
	}
}

async function findElapsedWorkspace(
	sql: Sql,
	{
		lastElapsedDeletion,
		failed,
	}: { readonly lastElapsedDeletion: Date; readonly failed: readonly string[] },
): Promise<WorkspaceId | undefined> {
	const [found] = z
		.array(elapsedWorkspaceRow)
		.max(1)
		.parse(
			await sql`
				SELECT id FROM core.workspaces
				WHERE deleted_at <= ${lastElapsedDeletion}
					AND id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(failed)}::text::jsonb)::uuid)
				ORDER BY deleted_at, id
				LIMIT 1
				FOR UPDATE SKIP LOCKED`,
		);
	return found?.id;
}

type Removal = { readonly removed: number; readonly isComplete: boolean };

type RemoveFromTable = (
	sql: Sql,
	workspace: WorkspaceId,
	atMost: number,
) => Promise<readonly unknown[]>;

const removedRows = z.tuple([
	z.object({ removed: z.number(), found: z.number() }),
]);

const TABLES_OF_A_WORKSPACE: readonly RemoveFromTable[] = [
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT u.ctid FROM core.collab_updates u
			JOIN core.collab_documents d ON d.document_id = u.document_id
			WHERE d.workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.collab_updates WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.collab_documents WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.collab_documents WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.links WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.links WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.objects WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.objects WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.memberships WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.memberships WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.invitations WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.invitations WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.layouts WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.layouts WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.workspace_layouts WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.workspace_layouts WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.workspace_setting_values WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.workspace_setting_values WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.secrets WHERE scope = 'workspace' AND holder = ${workspace}::text LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.secrets WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.idempotency_keys WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.idempotency_keys WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
	(sql, workspace, atMost) => sql`
		WITH found AS MATERIALIZED (
			SELECT ctid FROM core.jobs WHERE workspace_id = ${workspace} LIMIT ${atMost + 1}
		), removed AS (
			DELETE FROM core.jobs WHERE ctid = ANY(ARRAY(SELECT ctid FROM found LIMIT ${atMost})) RETURNING 1
		)
		SELECT (SELECT count(*) FROM removed)::integer AS removed, (SELECT count(*) FROM found)::integer AS found`,
];

async function removeRows(
	sql: Sql,
	workspace: WorkspaceId,
	atMost: number,
): Promise<Removal> {
	let removed = 0;
	for (const removeFromTable of TABLES_OF_A_WORKSPACE) {
		const [table] = removedRows.parse(
			await removeFromTable(sql, workspace, atMost - removed),
		);
		removed += table.removed;
		if (table.found > table.removed) return { removed, isComplete: false };
	}
	return { removed, isComplete: true };
}

async function purge(
	ctx: JobContext,
	events: EventRegistry,
	workspace: WorkspaceId,
): Promise<void> {
	const { sql } = ctx;
	await recordAuditEntry(sql, {
		id: ctx.newId(),
		occurredAt: ctx.now(),
		actor: CORE_ACTOR,
		apiTokenId: null,
		operation: jobName(CORE_OWNER_NAME, { name: PURGE_JOB_NAME }),
		workspace,
		outcome: {
			result: "succeeded",
			subject: { ...NO_AUDIT_SUBJECT, workspace },
		},
	});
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
