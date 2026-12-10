import {
	ACTOR_KINDS,
	type Actor,
	actorId,
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { isUuidActorId, type NamedActor } from "./actor-id.ts";
import { defineInstanceAdminWorkspaceOperation } from "./operation-registry.ts";
import { quote } from "./quote.ts";
import { revokeChannelAccess } from "./realtime.ts";
import { type RoleName, roleNameSchema } from "./role-name.ts";
import { shareRole } from "./roles.ts";
import {
	activeServiceAccountErrors,
	holdActiveServiceAccount,
} from "./service-accounts.ts";
import { activeUserErrors, holdActiveUser } from "./users.ts";

export type NewMembership = {
	readonly workspace: WorkspaceId;
	readonly actor: Actor;
	readonly role: RoleName;
	readonly createdAt: Date;
};

export type FoundMembership =
	| { readonly kind: "no_workspace" }
	| { readonly kind: "not_member" }
	| { readonly kind: "member"; readonly role: RoleName };

export type MembershipLock = "share" | "none";

const MAX_ACTOR_ID_LENGTH = 200;

const membershipRow = z.object({ role: roleNameSchema });

const workspaceRow = z.object({ id: z.string() });

export async function grantMembership(
	sql: SQL,
	membership: NewMembership,
): Promise<void> {
	await sql`
		INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at)
		VALUES (${membership.workspace}, ${membership.actor.kind}, ${membership.actor.id}, ${membership.role}, ${membership.createdAt})`;
}

export async function findMembership(
	sql: SQL,
	workspace: WorkspaceId,
	actor: Actor,
	lock: MembershipLock,
): Promise<FoundMembership> {
	if (!(await isWorkspaceVisible(sql, workspace, lock)))
		return { kind: "no_workspace" };
	const membership = await membershipOf(sql, workspace, actor, lock);
	return membership === undefined
		? { kind: "not_member" }
		: { kind: "member", role: membership.role };
}

async function isWorkspaceVisible(
	sql: SQL,
	workspace: WorkspaceId,
	lock: MembershipLock,
): Promise<boolean> {
	const rows = z
		.array(workspaceRow)
		.max(1)
		.parse(
			await sql`
				SELECT id FROM core.workspaces
				WHERE id = ${workspace} AND deleted_at IS NULL
				${lock === "share" ? sql`FOR SHARE` : sql``}`,
		);
	return rows.length === 1;
}

type MembershipRow = z.infer<typeof membershipRow>;

function onlyMembershipOf(rows: readonly unknown[]): MembershipRow | undefined {
	const [membership] = z.array(membershipRow).max(1).parse(rows);
	return membership;
}

async function membershipOf(
	sql: SQL,
	workspace: WorkspaceId,
	actor: Actor,
	lock: MembershipLock,
): Promise<MembershipRow | undefined> {
	switch (lock) {
		case "share": {
			const membership = onlyMembershipOf(
				await sql`
					SELECT role FROM core.memberships
					WHERE workspace_id = ${workspace} AND actor_kind = ${actor.kind} AND actor_id = ${actor.id}
					FOR SHARE`,
			);
			if (membership === undefined) return undefined;
			return (await shareRole(sql, membership.role)) === "shared"
				? membership
				: undefined;
		}
		case "none":
			return onlyMembershipOf(
				await sql`
					SELECT role FROM core.memberships
					WHERE workspace_id = ${workspace} AND actor_kind = ${actor.kind} AND actor_id = ${actor.id}`,
			);
	}
}

export const membershipManage = defineRight({
	name: "core.membership.manage",
	defaultRoles: [],
});

const memberActor = z.object({
	kind: z.enum(ACTOR_KINDS),
	id: z.string().min(1).max(MAX_ACTOR_ID_LENGTH),
});

const grantedMemberActor = z.object({
	kind: z.enum(ACTOR_KINDS),
	id: z.string().min(1).max(MAX_ACTOR_ID_LENGTH).refine(isUuidActorId),
});

async function holdGrantee(sql: Sql, named: NamedActor): Promise<Actor> {
	switch (named.kind) {
		case "service_account":
			await holdActiveServiceAccount(sql, named.id);
			break;
		case "user":
			await holdActiveUser(sql, named.id);
	}
	// Held, so a user or service account has this ID and it is an actor ID.
	return { kind: named.kind, id: actorId(named.id) };
}

export const grantMembershipOperation = defineInstanceAdminWorkspaceOperation({
	name: "grantMembership",
	kind: "mutation",
	target: "workspace",
	right: membershipManage.name,
	input: z.object({ actor: memberActor, role: roleNameSchema }),
	output: z.object({
		workspace: z.string(),
		actor: grantedMemberActor,
		role: roleNameSchema,
	}),
	errors: defineOperationErrors({
		unknown_role: {
			kind: "not_found",
			description: "no role has this name",
		},
		...activeServiceAccountErrors,
		...activeUserErrors,
	}),
	execute: async ({ actor, role }, ctx) => {
		if ((await shareRole(ctx.sql, role)) === "no_role")
			throw new OperationError(
				"not_found",
				"unknown_role",
				`no role is named ${quote(role)}`,
			);
		const grantee = await holdGrantee(ctx.sql, actor);
		await ctx.sql`
			INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at)
			VALUES (${ctx.workspace}, ${grantee.kind}, ${grantee.id}, ${role}, ${ctx.now()})
			ON CONFLICT (workspace_id, actor_kind, actor_id) DO UPDATE SET role = EXCLUDED.role`;
		return { workspace: ctx.workspace, actor: grantee, role };
	},
	auditSubject: (_input, { actor, role }) => ({
		workspace: null,
		member: actor,
		role,
		rights: null,
		apiToken: null,
		apiTokenLimits: null,
		setting: null,
		override: null,
		plugin: null,
		source: null,
		pluginData: null,
	}),
});

export const revokeMembershipOperation = defineInstanceAdminWorkspaceOperation({
	name: "revokeMembership",
	kind: "mutation",
	target: "workspace",
	right: membershipManage.name,
	input: z.object({ actor: memberActor }),
	output: z.object({ revoked: z.boolean(), role: roleNameSchema.nullable() }),
	errors: defineOperationErrors({}),
	execute: async ({ actor }, ctx) => {
		const revoked = onlyMembershipOf(
			await ctx.sql`
				DELETE FROM core.memberships
				WHERE workspace_id = ${ctx.workspace} AND actor_kind = ${actor.kind} AND actor_id = ${actor.id}
				RETURNING role`,
		);
		// An ID that is no UUID actor ID belongs to no caller, so no channel
		// access ends with it.
		if (isUuidActorId(actor.id))
			await revokeChannelAccess(ctx.sql, {
				kind: "membership",
				workspace: ctx.workspace,
				actor: { kind: actor.kind, id: actor.id },
			});
		return revoked === undefined
			? { revoked: false, role: null }
			: { revoked: true, role: revoked.role };
	},
	auditSubject: ({ actor }, { role }) => ({
		workspace: null,
		member: isUuidActorId(actor.id) ? { kind: actor.kind, id: actor.id } : null,
		role,
		rights: null,
		apiToken: null,
		apiTokenLimits: null,
		setting: null,
		override: null,
		plugin: null,
		source: null,
		pluginData: null,
	}),
});
