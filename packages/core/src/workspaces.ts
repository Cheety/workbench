import {
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
	type WorkspaceId,
	workspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { DAY_MS } from "./durations.ts";
import {
	invalidCursorErrors,
	type Keyset,
	pageOf,
	pageRequestSchema,
} from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { revokeChannelAccess } from "./realtime.ts";
import { roleNameSchema } from "./role-name.ts";
import { workspaceIdInputSchema, workspaceIdSchema } from "./workspace-id.ts";

export type NewWorkspace = {
	readonly id: string;
	readonly name: string;
	readonly createdAt: Date;
};

const MAX_CURSOR_LENGTH = 2000;

const MAX_WORKSPACE_NAME_LENGTH = 200;

export async function createWorkspace(
	sql: Sql,
	workspace: NewWorkspace,
): Promise<void> {
	await sql`INSERT INTO core.workspaces (id, name, created_at) VALUES (${workspace.id}, ${workspace.name}, ${workspace.createdAt})`;
}

export const workspaceCreate = defineRight({
	name: "core.workspace.create",
	defaultRoles: [],
});

export const workspaceDelete = defineRight({
	name: "core.workspace.delete",
	defaultRoles: [],
});

export const workspaceRestore = defineRight({
	name: "core.workspace.restore",
	defaultRoles: [],
});

export const workspaceList = defineRight({
	name: "core.workspace.list",
	defaultRoles: [],
});

const workspace = z.object({ id: workspaceIdSchema, name: z.string() });

export const createWorkspaceOperation = defineInstanceOperation({
	name: "createWorkspace",
	kind: "mutation",
	right: workspaceCreate.name,
	input: z.object({
		name: z.string().trim().min(1).max(MAX_WORKSPACE_NAME_LENGTH),
	}),
	output: workspace,
	errors: defineOperationErrors({}),
	execute: async ({ name }, ctx) => {
		const id = workspaceId(ctx.newId());
		await createWorkspace(ctx.sql, { id, name, createdAt: ctx.now() });
		return { id, name };
	},
	auditSubject: (_input, { id }) => ({
		...NO_AUDIT_SUBJECT,
		workspace: id,
	}),
});

const TRASH_PERIOD_MS = 30 * DAY_MS;

export function lastElapsedDeletionAt(now: Date): Date {
	return new Date(now.getTime() - TRASH_PERIOD_MS);
}

const workspaceDeletionRow = z.object({
	id: workspaceIdSchema,
	name: z.string(),
	deleted_at: z.date().nullable(),
});

type WorkspaceDeletionRow = z.infer<typeof workspaceDeletionRow>;

function onlyWorkspaceDeletionOf(
	rows: readonly unknown[],
): WorkspaceDeletionRow | undefined {
	const [found] = z.array(workspaceDeletionRow).max(1).parse(rows);
	return found;
}

function workspaceNotFound(): OperationError {
	return new OperationError(
		"not_found",
		"workspace_not_found",
		"no workspace has this id",
	);
}

const workspaceNotFoundErrors = defineOperationErrors({
	workspace_not_found: {
		kind: "not_found",
		description: "no workspace has this id",
	},
});

const deletedWorkspace = workspace.extend({
	deletedAt: z.iso.datetime(),
	restorableUntil: z.iso.datetime(),
});

function describeDeleted(
	id: WorkspaceId,
	name: string,
	deletedAt: Date,
): z.infer<typeof deletedWorkspace> {
	return {
		id,
		name,
		deletedAt: deletedAt.toISOString(),
		restorableUntil: new Date(
			deletedAt.getTime() + TRASH_PERIOD_MS,
		).toISOString(),
	};
}

export const deleteWorkspaceOperation = defineInstanceOperation({
	name: "deleteWorkspace",
	kind: "mutation",
	right: workspaceDelete.name,
	input: z.object({ workspace: workspaceIdInputSchema }),
	output: deletedWorkspace,
	errors: workspaceNotFoundErrors,
	execute: async ({ workspace }, ctx) => {
		const deleted = onlyWorkspaceDeletionOf(
			await ctx.sql`
				UPDATE core.workspaces SET deleted_at = ${ctx.now()}
				WHERE id = ${workspace} AND deleted_at IS NULL
				RETURNING id, name, deleted_at`,
		);
		const found =
			deleted ??
			onlyWorkspaceDeletionOf(
				await ctx.sql`
					SELECT id, name, deleted_at FROM core.workspaces
					WHERE id = ${workspace}`,
			);
		if (found === undefined || found.deleted_at === null)
			throw workspaceNotFound();
		await revokeChannelAccess(ctx.sql, { kind: "workspace", workspace });
		return describeDeleted(found.id, found.name, found.deleted_at);
	},
	auditSubject: ({ workspace }) => ({ ...NO_AUDIT_SUBJECT, workspace }),
});

export const restoreWorkspaceOperation = defineInstanceOperation({
	name: "restoreWorkspace",
	kind: "mutation",
	right: workspaceRestore.name,
	input: z.object({ workspace: workspaceIdInputSchema }),
	output: workspace,
	errors: workspaceNotFoundErrors,
	execute: async ({ workspace }, ctx) => {
		const restored = onlyWorkspaceDeletionOf(
			await ctx.sql`
				UPDATE core.workspaces SET deleted_at = NULL
				WHERE id = ${workspace} AND deleted_at > ${lastElapsedDeletionAt(ctx.now())}
				RETURNING id, name, deleted_at`,
		);
		const found =
			restored ??
			onlyWorkspaceDeletionOf(
				await ctx.sql`
					SELECT id, name, deleted_at FROM core.workspaces
					WHERE id = ${workspace}`,
			);
		if (found === undefined || found.deleted_at !== null)
			throw workspaceNotFound();
		return { id: found.id, name: found.name };
	},
	auditSubject: ({ workspace }) => ({ ...NO_AUDIT_SUBJECT, workspace }),
});

const listedWorkspaceRow = z.object({
	id: z.string(),
	name: z.string(),
	role: roleNameSchema,
});

type WorkspacePosition = {
	readonly name: string;
	readonly id: string;
};

const listedWorkspaces: Keyset<
	z.infer<typeof listedWorkspaceRow>,
	WorkspacePosition
> = {
	list: "the list of workspaces",
	row: listedWorkspaceRow,
	position: z
		.tuple([z.string(), z.guid()])
		.transform(([name, id]) => ({ name, id })),
	positionOf: ({ name, id }) => ({ name, id }),
	encode: ({ name, id }) => [name, id],
};

export const workspacePage = z.object({
	workspaces: z.array(workspace.extend({ role: roleNameSchema })),
	nextCursor: z.string().nullable(),
});

export const listWorkspacesOperation = defineInstanceOperation({
	name: "listWorkspaces",
	kind: "query",
	right: workspaceList.name,
	input: pageRequestSchema(MAX_CURSOR_LENGTH),
	output: workspacePage,
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(listedWorkspaces, request, (after, upTo) =>
			after === null
				? ctx.sql`
					SELECT workspaces.id, workspaces.name, memberships.role
					FROM core.memberships
					JOIN core.workspaces ON workspaces.id = memberships.workspace_id
					WHERE memberships.actor_kind = ${ctx.actor.kind} AND memberships.actor_id = ${ctx.actor.id}
						AND workspaces.deleted_at IS NULL
					ORDER BY workspaces.name, workspaces.id
					LIMIT ${upTo}`
				: ctx.sql`
					SELECT workspaces.id, workspaces.name, memberships.role
					FROM core.memberships
					JOIN core.workspaces ON workspaces.id = memberships.workspace_id
					WHERE memberships.actor_kind = ${ctx.actor.kind} AND memberships.actor_id = ${ctx.actor.id}
						AND workspaces.deleted_at IS NULL
						AND (workspaces.name, workspaces.id) > (${after.name}, ${after.id})
					ORDER BY workspaces.name, workspaces.id
					LIMIT ${upTo}`,
		);
		return { workspaces: page.rows, nextCursor: page.nextCursor };
	},
});
