import {
	type Actor,
	type ActorId,
	actorId,
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
	userDeactivated,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { actorIdInputSchema, actorIdSchema } from "./actor-id.ts";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { Secret } from "./config.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import {
	defineInstanceOperation,
	type InstanceContext,
} from "./operation-registry.ts";
import { revokeChannelAccess } from "./realtime.ts";
import { workspaceIdSchema } from "./workspace-id.ts";

const MAX_USER_NAME_LENGTH = 200;

const NUL = "\u0000";

export const userNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(MAX_USER_NAME_LENGTH)
	.refine((name) => !name.includes(NUL), {
		message: "must not contain a NUL character",
	});

const PASSWORD_LENGTH = { min: 15, max: 256 } as const;

const passwordText = z.string().max(PASSWORD_LENGTH.max);

export const loginPasswordSchema = passwordText.min(1);

export const newPasswordSchema = passwordText.min(PASSWORD_LENGTH.min);

export const PASSWORD_RULE = `the password must have ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters`;

const PASSWORD_ALGORITHM = "argon2id";

export class InvalidPasswordError extends Error {
	constructor() {
		super(PASSWORD_RULE);
		this.name = "InvalidPasswordError";
	}
}

export type NewUser = {
	readonly name: string;
	readonly password: Secret;
};

export type UserSources = {
	readonly now: () => Date;
	readonly newId: () => string;
	readonly hashPassword: (password: string) => Promise<string>;
};

export function checkPassword(password: Secret): void {
	if (!newPasswordSchema.safeParse(password.reveal()).success)
		throw new InvalidPasswordError();
}

export function hashPassword(password: string): Promise<string> {
	return Bun.password.hash(password, { algorithm: PASSWORD_ALGORITHM });
}

export type NewHashedUser = {
	readonly id: string;
	readonly name: string;
	readonly passwordHash: string;
	readonly createdAt: Date;
};

export type HashedUserCreation = "created" | "user_name_taken";

export async function insertHashedUser(
	sql: SQL,
	user: NewHashedUser,
): Promise<HashedUserCreation> {
	const created = await sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${user.id}, ${user.name}, ${user.passwordHash}, ${user.createdAt})
		ON CONFLICT (name) DO NOTHING
		RETURNING id`;
	return created.length === 0 ? "user_name_taken" : "created";
}

export type UserCreation =
	| { readonly created: true; readonly id: ActorId }
	| { readonly created: false; readonly reason: "user_name_taken" };

export async function createUser(
	sql: SQL,
	user: NewUser,
	sources: UserSources,
): Promise<UserCreation> {
	checkPassword(user.password);
	const id = actorId(sources.newId());
	const creation = await insertHashedUser(sql, {
		id,
		name: user.name,
		passwordHash: await sources.hashPassword(user.password.reveal()),
		createdAt: sources.now(),
	});
	if (creation === "user_name_taken")
		return { created: false, reason: creation };
	return { created: true, id };
}

export type StoredUser = {
	readonly id: ActorId;
	readonly name: string;
	readonly passwordHash: string | null;
	readonly isDeactivated: boolean;
};

const storedUserRow = z
	.object({
		id: actorIdSchema,
		name: z.string(),
		password_hash: z.string().nullable(),
		deactivated_at: z.date().nullable(),
	})
	.transform(
		({ id, name, password_hash, deactivated_at }): StoredUser => ({
			id,
			name,
			passwordHash: password_hash,
			isDeactivated: deactivated_at !== null,
		}),
	);

const userId = z.guid();

const deactivationRow = z.object({ deactivated_at: z.date().nullable() });

type DeactivationRow = z.infer<typeof deactivationRow>;

async function findHeldDeactivation(
	sql: Sql,
	id: string,
): Promise<DeactivationRow | undefined> {
	const [found] = z
		.array(deactivationRow)
		.max(1)
		.parse(
			await sql`
				SELECT deactivated_at
				FROM core.users
				WHERE id = ${id}
				FOR SHARE`,
		);
	return found;
}

export async function isDeactivatedOrMissingUser(
	sql: Sql,
	id: ActorId,
): Promise<boolean> {
	if (!userId.safeParse(id).success) return true;
	const found = await findHeldDeactivation(sql, id);
	return found === undefined || found.deactivated_at !== null;
}

export async function holdActiveUser(sql: Sql, id: string): Promise<void> {
	if (!userId.safeParse(id).success) throw userNotFound();
	const found = await findHeldDeactivation(sql, id);
	if (found === undefined) throw userNotFound();
	if (found.deactivated_at !== null)
		throw new OperationError(
			"rejected",
			"user_deactivated",
			"the user is deactivated and gets no further membership",
		);
}

export async function findUserByName(
	sql: SQL,
	name: string,
): Promise<StoredUser | undefined> {
	const [row] = await sql`
		SELECT id, name, password_hash, deactivated_at FROM core.users WHERE name = ${name}`;
	return row === undefined ? undefined : storedUserRow.parse(row);
}

export const userManage = defineRight({
	name: "core.user.manage",
	defaultRoles: [],
});

const describedUser = z.object({
	id: actorIdSchema,
	name: z.string(),
	createdAt: z.iso.datetime(),
	deactivatedAt: z.iso.datetime().nullable(),
});

type DescribedUser = z.infer<typeof describedUser>;

const managedUserRow = z.object({
	id: actorIdSchema,
	name: z.string(),
	created_at: z.date(),
	deactivated_at: z.date().nullable(),
});

type ManagedUserRow = z.infer<typeof managedUserRow>;

function describeUser(row: ManagedUserRow): DescribedUser {
	return {
		id: row.id,
		name: row.name,
		createdAt: row.created_at.toISOString(),
		deactivatedAt: row.deactivated_at?.toISOString() ?? null,
	};
}

function userNotFound(): OperationError {
	return new OperationError(
		"not_found",
		"user_not_found",
		"no user has this id",
	);
}

function onlyUserOf(rows: readonly unknown[]): ManagedUserRow | undefined {
	const [found] = z.array(managedUserRow).max(1).parse(rows);
	return found;
}

async function getUser(sql: Sql, id: ActorId): Promise<ManagedUserRow> {
	const found = onlyUserOf(
		await sql`
			SELECT id, name, created_at, deactivated_at
			FROM core.users
			WHERE id = ${id}`,
	);
	if (found === undefined) throw userNotFound();
	return found;
}

async function holdUser(sql: Sql, id: ActorId): Promise<ManagedUserRow> {
	const found = onlyUserOf(
		await sql`
			SELECT id, name, created_at, deactivated_at
			FROM core.users
			WHERE id = ${id}
			FOR UPDATE`,
	);
	if (found === undefined) throw userNotFound();
	return found;
}

const memberWorkspaceRow = z.object({ workspace_id: workspaceIdSchema });

async function workspacesOfMember(
	sql: Sql,
	member: Actor,
): Promise<WorkspaceId[]> {
	return z
		.array(memberWorkspaceRow)
		.parse(
			await sql`
				SELECT workspace_id FROM core.memberships
				WHERE actor_kind = ${member.kind} AND actor_id = ${member.id}
				ORDER BY workspace_id`,
		)
		.map(({ workspace_id }) => workspace_id);
}

function manageableUser(ctx: InstanceContext, user: ActorId): Actor {
	const member: Actor = { kind: "user", id: user };
	if (ctx.isInstanceAdmin(member)) ctx.deny("instance_admin_user", member);
	return member;
}

const affectedUser = (
	_input: unknown,
	{ id }: { readonly id: ActorId },
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	member: { kind: "user", id },
});

const userNotFoundErrors = defineOperationErrors({
	user_not_found: {
		kind: "not_found",
		description: "no user has this id",
	},
});

export const activeUserErrors = defineOperationErrors({
	...userNotFoundErrors,
	user_deactivated: {
		kind: "rejected",
		description: "the user is deactivated and gets no further membership",
	},
});

const instanceAdminUserErrors = defineOperationErrors({
	instance_admin_user: {
		kind: "rejected",
		description:
			"a user that is an instance admin is not deactivated or deleted",
	},
});

export const deactivateUserOperation = defineInstanceOperation({
	name: "deactivateUser",
	kind: "mutation",
	right: userManage.name,
	input: z.object({ user: actorIdInputSchema }),
	output: describedUser,
	errors: defineOperationErrors({
		...instanceAdminUserErrors,
		...userNotFoundErrors,
	}),
	execute: async ({ user }, ctx) => {
		const member = manageableUser(ctx, user);
		const deactivated = onlyUserOf(
			await ctx.sql`
					UPDATE core.users
					SET deactivated_at = ${ctx.now()}
					WHERE id = ${user} AND deactivated_at IS NULL
					RETURNING id, name, created_at, deactivated_at`,
		);
		if (deactivated === undefined)
			return describeUser(await getUser(ctx.sql, user));
		await revokeChannelAccess(ctx.sql, { kind: "actor", actor: member });
		await ctx.publish(
			userDeactivated,
			{ user },
			await workspacesOfMember(ctx.sql, member),
		);
		return describeUser(deactivated);
	},
	auditSubject: affectedUser,
});

const deletedUser = z.object({ deletedAt: z.iso.datetime() });

export const deleteUserOperation = defineInstanceOperation({
	name: "deleteUser",
	kind: "mutation",
	right: userManage.name,
	input: z.object({ user: actorIdInputSchema }),
	output: deletedUser,
	errors: defineOperationErrors({
		...instanceAdminUserErrors,
		...userNotFoundErrors,
		user_not_deactivated: {
			kind: "rejected",
			description: "only a deactivated user is deleted",
		},
	}),
	execute: async ({ user }, ctx) => {
		manageableUser(ctx, user);
		const held = await holdUser(ctx.sql, user);
		if (held.deactivated_at === null)
			throw new OperationError(
				"rejected",
				"user_not_deactivated",
				"only a deactivated user is deleted; deactivate the user with core.deactivateUser first",
			);
		const pseudonym = ctx.newId();
		await ctx.sql`
			UPDATE core.audit_entries SET actor_id = ${pseudonym}
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`
			UPDATE core.audit_entries SET member_id = ${pseudonym}
			WHERE member_kind = 'user' AND member_id = ${user}`;
		await ctx.sql`
			DELETE FROM core.memberships
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`
			DELETE FROM core.layouts
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`
			DELETE FROM core.user_setting_values
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`
			DELETE FROM core.shortcuts
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`DELETE FROM core.secrets WHERE user_id = ${user}`;
		await ctx.sql`
			DELETE FROM core.idempotency_keys
			WHERE actor_kind = 'user' AND actor_id = ${user}`;
		await ctx.sql`DELETE FROM core.sessions WHERE user_id = ${user}`;
		await ctx.sql`DELETE FROM core.users WHERE id = ${user}`;
		return { deletedAt: ctx.now().toISOString() };
	},
	auditSubject: () => NO_AUDIT_SUBJECT,
});

const listedUsers = newestFirstKeyset(
	"the list of users",
	managedUserRow,
	(row) => row.created_at,
);

export const listUsersOperation = defineInstanceOperation({
	name: "listUsers",
	kind: "query",
	right: userManage.name,
	input: newestFirstPageRequest,
	output: z.object({
		users: z.array(describedUser),
		nextCursor: z.string().nullable(),
	}),
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(listedUsers, request, (after, upTo) => {
			const { at, id } = after ?? PAST_THE_NEWEST;
			return ctx.sql`
				SELECT id, name, created_at, deactivated_at
				FROM core.users
				WHERE (created_at, id) < (${at}, ${id})
				ORDER BY created_at DESC, id DESC
				LIMIT ${upTo}`;
		});
		return {
			users: page.rows.map(describeUser),
			nextCursor: page.nextCursor,
		};
	},
});
