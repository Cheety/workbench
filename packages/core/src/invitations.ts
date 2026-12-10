import {
	type ActorId,
	defineCronJob,
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { Secret } from "./config.ts";
import { DAY_MS } from "./day.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import { MINUTE_MS } from "./minute.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { quote } from "./quote.ts";
import { type RoleName, roleNameSchema } from "./role-name.ts";
import { shareRole } from "./roles.ts";
import { expiryAfter } from "./valid-days.ts";
import { workspaceIdInputSchema, workspaceIdSchema } from "./workspace-id.ts";

export const INVITATION_TOKEN_PREFIX = "wbi_";

const INVITATION_TOKEN_BYTES = 32;

export const MAX_INVITATION_VALID_DAYS = 30;

export const MOST_REDEMPTION_ATTEMPTS = 5;

export const REDEMPTION_THROTTLE_WINDOW_MS = 15 * MINUTE_MS;

const RETENTION_MS = 30 * DAY_MS;

const MOST_REMOVED_PER_RUN = 1000;

export type RedemptionAttempt =
	| { readonly allowed: true }
	| { readonly allowed: false; readonly retryAfterMs: number };

export type InvitationRefusal =
	| "unknown_invitation"
	| "invitation_redeemed"
	| "invitation_revoked"
	| "invitation_expired"
	| "workspace_not_found";

export type RedeemableInvitation = {
	readonly id: string;
	readonly workspace: WorkspaceId;
	readonly role: RoleName;
};

export type FoundInvitation =
	| { readonly redeemable: true; readonly invitation: RedeemableInvitation }
	| { readonly redeemable: false; readonly reason: InvitationRefusal };

export type InvitationLock = "update" | "none";

export type InvitationRedemption = {
	readonly invitation: string;
	readonly user: ActorId;
	readonly redeemedAt: Date;
};

const storedInvitationRow = z.object({
	id: z.string(),
	workspace_id: workspaceIdSchema,
	role: roleNameSchema,
	expires_at: z.date(),
	revoked_at: z.date().nullable(),
	redeemed_at: z.date().nullable(),
	is_workspace_deleted: z.boolean(),
});

export function newInvitationToken(
	randomBytes: (length: number) => Uint8Array,
): Secret {
	return new Secret(
		`${INVITATION_TOKEN_PREFIX}${Buffer.from(randomBytes(INVITATION_TOKEN_BYTES)).toString("base64url")}`,
	);
}

function invitationTokenHash(token: string): string {
	return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export const invitationManage = defineRight({
	name: "core.invitation.manage",
	defaultRoles: [],
});

export const createInvitationOperation = defineInstanceOperation({
	name: "createInvitation",
	kind: "mutation",
	right: invitationManage.name,
	input: z.object({
		workspace: workspaceIdInputSchema,
		role: roleNameSchema,
		validDays: z.number().int().min(1).max(MAX_INVITATION_VALID_DAYS),
	}),
	output: z.object({
		id: z.string(),
		token: z.string(),
		workspace: workspaceIdSchema,
		role: roleNameSchema,
		expiresAt: z.iso.datetime(),
	}),
	errors: defineOperationErrors({
		workspace_not_found: {
			kind: "not_found",
			description: "no workspace has this id",
		},
		unknown_role: {
			kind: "not_found",
			description: "no role has this name",
		},
	}),
	execute: async ({ workspace, role, validDays }, ctx) => {
		const workspaces = await ctx.sql`
			SELECT id FROM core.workspaces
			WHERE id = ${workspace} AND deleted_at IS NULL
			FOR SHARE`;
		if (workspaces.length === 0)
			throw new OperationError(
				"not_found",
				"workspace_not_found",
				"no workspace has this id",
			);
		if ((await shareRole(ctx.sql, role)) === "no_role")
			throw new OperationError(
				"not_found",
				"unknown_role",
				`no role is named ${quote(role)}`,
			);
		const id = ctx.newId();
		const token = ctx.newInvitationToken();
		const createdAt = ctx.now();
		const expiresAt = expiryAfter(createdAt, validDays);
		await ctx.sql`
			INSERT INTO core.invitations (id, token_hash, workspace_id, role, created_at, expires_at)
			VALUES (${id}, ${invitationTokenHash(token.reveal())}, ${workspace}, ${role}, ${createdAt}, ${expiresAt})`;
		return {
			id,
			token: token.reveal(),
			workspace,
			role,
			expiresAt: expiresAt.toISOString(),
		};
	},
	auditSubject: ({ workspace, role }) => ({
		...NO_AUDIT_SUBJECT,
		workspace,
		role,
	}),
});

const revokedRow = z.object({
	workspace_id: workspaceIdSchema,
	role: roleNameSchema,
	revoked_at: z.date(),
});

function invitationNotFound(): OperationError {
	return new OperationError(
		"not_found",
		"invitation_not_found",
		"no invitation has this id",
	);
}

export const revokeInvitationOperation = defineInstanceOperation({
	name: "revokeInvitation",
	kind: "mutation",
	right: invitationManage.name,
	input: z.object({ id: z.uuid() }),
	output: z.object({
		id: z.string(),
		workspace: workspaceIdSchema,
		role: roleNameSchema,
		revokedAt: z.iso.datetime(),
	}),
	errors: defineOperationErrors({
		invitation_not_found: {
			kind: "not_found",
			description: "no invitation has this id",
		},
		invitation_redeemed: {
			kind: "rejected",
			description: "the invitation was redeemed already and cannot be revoked",
		},
	}),
	execute: async ({ id }, ctx) => {
		const visible = await ctx.sql`
			SELECT invitations.id
			FROM core.invitations
			JOIN core.workspaces ON workspaces.id = invitations.workspace_id
			WHERE invitations.id = ${id} AND workspaces.deleted_at IS NULL
			FOR SHARE OF workspaces`;
		if (visible.length === 0) throw invitationNotFound();
		const rows = await ctx.sql`
			UPDATE core.invitations
			SET revoked_at = COALESCE(revoked_at, ${ctx.now()})
			WHERE id = ${id} AND redeemed_at IS NULL
			RETURNING workspace_id, role, revoked_at`;
		const [revoked] = z.array(revokedRow).max(1).parse(rows);
		if (revoked === undefined) {
			const existing = await ctx.sql`
				SELECT 1 FROM core.invitations WHERE id = ${id}`;
			throw existing.length === 0
				? invitationNotFound()
				: new OperationError(
						"rejected",
						"invitation_redeemed",
						"the invitation was redeemed already and cannot be revoked",
					);
		}
		return {
			id,
			workspace: revoked.workspace_id,
			role: revoked.role,
			revokedAt: revoked.revoked_at.toISOString(),
		};
	},
	auditSubject: (_input, { workspace, role }) => ({
		...NO_AUDIT_SUBJECT,
		workspace,
		role,
	}),
});

const listedInvitationRow = z.object({
	id: z.string(),
	workspace_id: z.string(),
	role: roleNameSchema,
	created_at: z.date(),
	expires_at: z.date(),
	redeemed_at: z.date().nullable(),
	revoked_at: z.date().nullable(),
});

const listedInvitations = newestFirstKeyset(
	"the list of invitations",
	listedInvitationRow,
	(row) => row.created_at,
);

export const listInvitationsOperation = defineInstanceOperation({
	name: "listInvitations",
	kind: "query",
	right: invitationManage.name,
	input: newestFirstPageRequest,
	output: z.object({
		invitations: z.array(
			z.object({
				id: z.string(),
				workspace: z.string(),
				role: roleNameSchema,
				createdAt: z.iso.datetime(),
				expiresAt: z.iso.datetime(),
				redeemedAt: z.iso.datetime().nullable(),
				revokedAt: z.iso.datetime().nullable(),
			}),
		),
		nextCursor: z.string().nullable(),
	}),
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(listedInvitations, request, (after, upTo) => {
			const { at, id } = after ?? PAST_THE_NEWEST;
			return ctx.sql`
				SELECT invitations.id, invitations.workspace_id, invitations.role, invitations.created_at,
					invitations.expires_at, invitations.redeemed_at, invitations.revoked_at
				FROM core.invitations
				JOIN core.workspaces ON workspaces.id = invitations.workspace_id
				WHERE workspaces.deleted_at IS NULL
					AND (invitations.created_at, invitations.id) < (${at}, ${id})
				ORDER BY invitations.created_at DESC, invitations.id DESC
				LIMIT ${upTo}`;
		});
		return {
			invitations: page.rows.map((row) => ({
				id: row.id,
				workspace: row.workspace_id,
				role: row.role,
				createdAt: row.created_at.toISOString(),
				expiresAt: row.expires_at.toISOString(),
				redeemedAt: row.redeemed_at?.toISOString() ?? null,
				revokedAt: row.revoked_at?.toISOString() ?? null,
			})),
			nextCursor: page.nextCursor,
		};
	},
});

async function findStoredInvitation(
	sql: Sql,
	tokenHash: string,
	lock: InvitationLock,
): Promise<z.infer<typeof storedInvitationRow> | undefined> {
	const rows = await sql`
		SELECT invitations.id, invitations.workspace_id, invitations.role, invitations.expires_at, invitations.revoked_at, invitations.redeemed_at,
			workspaces.deleted_at IS NOT NULL AS is_workspace_deleted
		FROM core.invitations
		JOIN core.workspaces ON workspaces.id = invitations.workspace_id
		WHERE invitations.token_hash = ${tokenHash}
		${lock === "update" ? sql`FOR UPDATE OF invitations FOR SHARE OF workspaces` : sql``}`;
	const [row] = z.array(storedInvitationRow).max(1).parse(rows);
	return row;
}

export async function findRedeemableInvitation(
	sql: Sql,
	token: Secret,
	now: Date,
	lock: InvitationLock,
): Promise<FoundInvitation> {
	const row = await findStoredInvitation(
		sql,
		invitationTokenHash(token.reveal()),
		lock,
	);
	if (row === undefined)
		return { redeemable: false, reason: "unknown_invitation" };
	if (row.redeemed_at !== null)
		return { redeemable: false, reason: "invitation_redeemed" };
	if (row.revoked_at !== null)
		return { redeemable: false, reason: "invitation_revoked" };
	if (row.expires_at <= now)
		return { redeemable: false, reason: "invitation_expired" };
	if (row.is_workspace_deleted)
		return { redeemable: false, reason: "workspace_not_found" };
	return {
		redeemable: true,
		invitation: { id: row.id, workspace: row.workspace_id, role: row.role },
	};
}

export class InvitationNotRedeemedError extends Error {
	constructor(invitation: string) {
		super(
			`the invitation ${quote(invitation)} was redeemed or revoked during its redemption`,
		);
		this.name = "InvitationNotRedeemedError";
	}
}

export async function markInvitationRedeemed(
	transaction: Sql,
	redemption: InvitationRedemption,
): Promise<void> {
	const updated = await transaction`
		UPDATE core.invitations
		SET redeemed_at = ${redemption.redeemedAt}, user_id = ${redemption.user}
		WHERE id = ${redemption.invitation} AND redeemed_at IS NULL AND revoked_at IS NULL
		RETURNING id`;
	if (updated.length !== 1)
		throw new InvitationNotRedeemedError(redemption.invitation);
}

const reservedRedemptionRow = z.object({
	redemption_window_started_at: z.date(),
	redemption_attempts: z.number(),
});

export async function reserveRedemptionAttempt(
	sql: Sql,
	invitation: string,
	now: Date,
): Promise<RedemptionAttempt> {
	const elapsedBy = new Date(now.getTime() - REDEMPTION_THROTTLE_WINDOW_MS);
	const rows = await sql`
		UPDATE core.invitations SET
			redemption_window_started_at = CASE
				WHEN redemption_window_started_at IS NULL OR redemption_window_started_at <= ${elapsedBy} THEN ${now}
				ELSE redemption_window_started_at
			END,
			redemption_attempts = CASE
				WHEN redemption_window_started_at IS NULL OR redemption_window_started_at <= ${elapsedBy} THEN 1
				ELSE LEAST(redemption_attempts + 1, ${MOST_REDEMPTION_ATTEMPTS + 1})
			END
		WHERE id = ${invitation}
		RETURNING redemption_window_started_at, redemption_attempts`;
	const [reserved] = z.tuple([reservedRedemptionRow]).parse(rows);
	if (reserved.redemption_attempts <= MOST_REDEMPTION_ATTEMPTS)
		return { allowed: true };
	return {
		allowed: false,
		retryAfterMs:
			reserved.redemption_window_started_at.getTime() +
			REDEMPTION_THROTTLE_WINDOW_MS -
			now.getTime(),
	};
}

export const removeRedeemedRevokedAndExpiredInvitations = defineCronJob({
	name: "removeRedeemedRevokedAndExpiredInvitations",
	schedule: "0 * * * *",
	maxAttempts: 3,
	run: async (_job, ctx) => {
		const endedBy = new Date(ctx.now().getTime() - RETENTION_MS);
		await ctx.sql`
			DELETE FROM core.invitations
			WHERE id IN (
				SELECT id FROM core.invitations
				WHERE expires_at <= ${endedBy} OR redeemed_at <= ${endedBy} OR revoked_at <= ${endedBy}
				LIMIT ${MOST_REMOVED_PER_RUN}
				FOR UPDATE SKIP LOCKED
			)`;
	},
});
