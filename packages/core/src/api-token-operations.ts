import {
	type Actor,
	type ActorId,
	defineOperationErrors,
	defineRight,
	OperationError,
} from "@workbench/sdk";
import { z } from "zod";
import { actorIdInputSchema, actorIdSchema } from "./actor-id.ts";
import {
	apiTokenHash,
	type CallingToken,
	isLineageRevoked,
	ScopeList,
	storedScopeList,
	type TokenScope,
} from "./api-tokens.ts";
import {
	type AuditedApiTokenLimits,
	NO_AUDIT_SUBJECT,
} from "./audit-subject.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	newestFirstPageRequestFields,
	PAST_THE_NEWEST,
	type PageRequest,
	pageOf,
} from "./keyset-pages.ts";
import {
	defineInstanceOperation,
	type InstanceContext,
} from "./operation-registry.ts";
import { quote } from "./quote.ts";
import {
	activeServiceAccountErrors,
	getServiceAccount,
	holdActiveServiceAccount,
	instanceAdminServiceAccountErrors,
	MAX_VALID_DAYS,
	pluginServiceAccountErrors,
	refusePluginServiceAccount,
	serviceAccountManage,
	serviceAccountNotFoundErrors,
} from "./service-accounts.ts";
import { expiryAfter } from "./valid-days.ts";

const MAX_SCOPE_ENTRIES = 100;

const MAX_OPERATION_NAME_LENGTH = 200;

export const apiTokenManage = defineRight({
	name: "core.api-token.manage",
	defaultRoles: [],
});

function nullableUniqueList<Item extends z.ZodType<string>>(item: Item) {
	return z
		.array(item)
		.min(1)
		.max(MAX_SCOPE_ENTRIES)
		.refine((items) => new Set(items).size === items.length, {
			message: "names an entry more than once",
		})
		.nullable();
}

const listedNames = z.array(z.string()).nullable();

const listedScope = { operations: listedNames, workspaces: listedNames };

function holderOf(ctx: InstanceContext): ActorId {
	if (ctx.actor.kind !== "service_account")
		throw new OperationError(
			"rejected",
			"not_a_service_account",
			"only a service account holds API tokens",
		);
	return ctx.actor.id;
}

type WantedApiToken = {
	readonly member: Actor | null;
	readonly scope: TokenScope;
	readonly expiresAt: Date;
};

function checkWithinCallingToken(
	ctx: InstanceContext,
	calling: CallingToken,
	wanted: WantedApiToken,
): void {
	if (!calling.scope.operations.covers(wanted.scope.operations))
		ctx.deny("operations_outside_calling_token", wanted.member);
	if (wanted.expiresAt > calling.expiresAt)
		ctx.deny("expiry_after_calling_token", wanted.member);
}

async function holdCallingToken(
	ctx: InstanceContext,
	calling: CallingToken,
	now: Date,
): Promise<void> {
	const held = await ctx.sql`
		SELECT id FROM core.api_tokens
		WHERE id = ${calling.id} AND revoked_at IS NULL AND expires_at > ${now}
		FOR SHARE`;
	if (held.length === 0 || (await isLineageRevoked(ctx.sql, calling.id)))
		throw new OperationError(
			"rejected",
			"calling_token_invalid",
			"the token of the call was revoked or expired while the call ran",
		);
}

const requestedToken = {
	validDays: z.number().int().min(1).max(MAX_VALID_DAYS),
	operations: nullableUniqueList(
		z.string().min(1).max(MAX_OPERATION_NAME_LENGTH),
	),
	workspaces: nullableUniqueList(z.uuid()),
};

const createdTokenOutput = {
	id: z.string(),
	token: z.string(),
	expiresAt: z.iso.datetime(),
	...listedScope,
};

type RequestedScope = {
	readonly operations: readonly string[] | null;
	readonly workspaces: readonly string[] | null;
};

type NewApiToken = {
	readonly holder: ActorId;
	readonly scope: TokenScope;
	readonly createdAt: Date;
	readonly expiresAt: Date;
	readonly createdByApiToken: string | null;
};

function scopeOf(ctx: InstanceContext, requested: RequestedScope): TokenScope {
	const unknown = (requested.operations ?? []).filter(
		(operation) => !ctx.operationNames.has(operation),
	);
	if (unknown.length > 0)
		throw new OperationError(
			"rejected",
			"unknown_scope_operation",
			`neither the core nor an active plugin has an operation named ${unknown.map(quote).join(", ")}`,
		);
	return {
		operations: ScopeList.of(requested.operations),
		workspaces: ScopeList.of(requested.workspaces),
	};
}

async function issueApiToken(ctx: InstanceContext, newToken: NewApiToken) {
	const id = ctx.newId();
	const token = ctx.newApiToken();
	await ctx.sql`
		INSERT INTO core.api_tokens (id, service_account_id, token_hash, created_at, expires_at, operations, workspaces, created_by_api_token_id)
		VALUES (${id}, ${newToken.holder}, ${apiTokenHash(token.reveal())}, ${newToken.createdAt}, ${newToken.expiresAt}, ${newToken.scope.operations.toJson()}::text::jsonb, ${newToken.scope.workspaces.toJson()}::text::jsonb, ${newToken.createdByApiToken})`;
	return {
		id,
		token: token.reveal(),
		expiresAt: newToken.expiresAt.toISOString(),
		operations: newToken.scope.operations.toList(),
		workspaces: newToken.scope.workspaces.toList(),
	};
}

function auditedLimitsOf(created: {
	readonly expiresAt: string;
	readonly operations: readonly string[] | null;
	readonly workspaces: readonly string[] | null;
}): AuditedApiTokenLimits {
	return {
		expiresAt: new Date(created.expiresAt),
		operations: created.operations,
		workspaces: created.workspaces,
	};
}

const notAServiceAccountErrors = defineOperationErrors({
	not_a_service_account: {
		kind: "rejected",
		description: "only a service account holds API tokens",
	},
});

const tokenScopeErrors = defineOperationErrors({
	unknown_scope_operation: {
		kind: "rejected",
		description: "the token scope names an operation that does not exist",
	},
	token_scope_exceeded: {
		kind: "rejected",
		description: "the requested scope or expiry exceeds the calling API token",
	},
});

const apiTokenNotFoundErrors = defineOperationErrors({
	api_token_not_found: {
		kind: "not_found",
		description: "the service account holds no API token with this id",
	},
});

export const createApiTokenOperation = defineInstanceOperation({
	name: "createApiToken",
	kind: "mutation",
	right: apiTokenManage.name,
	input: z.object(requestedToken),
	output: z.object(createdTokenOutput),
	errors: defineOperationErrors({
		...notAServiceAccountErrors,
		...tokenScopeErrors,
		calling_token_invalid: {
			kind: "rejected",
			description:
				"the API token of the call was revoked or expired while the call ran",
		},
		...activeServiceAccountErrors,
	}),
	execute: async (requested, ctx) => {
		const holder = holderOf(ctx);
		const scope = scopeOf(ctx, requested);
		const createdAt = ctx.now();
		const expiresAt = expiryAfter(createdAt, requested.validDays);
		const calling = ctx.apiToken;
		if (calling !== null) {
			checkWithinCallingToken(ctx, calling, {
				member: null,
				scope,
				expiresAt,
			});
			await holdCallingToken(ctx, calling, createdAt);
		}
		await holdActiveServiceAccount(ctx.sql, holder);
		return issueApiToken(ctx, {
			holder,
			scope,
			createdAt,
			expiresAt,
			createdByApiToken: calling?.id ?? null,
		});
	},
	auditSubject: (_input, created) => ({
		...NO_AUDIT_SUBJECT,
		apiToken: created.id,
		apiTokenLimits: auditedLimitsOf(created),
	}),
});

export const createServiceAccountApiTokenOperation = defineInstanceOperation({
	name: "createServiceAccountApiToken",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ serviceAccount: actorIdInputSchema, ...requestedToken }),
	output: z.object({ serviceAccount: actorIdSchema, ...createdTokenOutput }),
	errors: defineOperationErrors({
		...instanceAdminServiceAccountErrors,
		...activeServiceAccountErrors,
		...pluginServiceAccountErrors,
		...tokenScopeErrors,
	}),
	execute: async ({ serviceAccount, ...requested }, ctx) => {
		const member: Actor = { kind: "service_account", id: serviceAccount };
		if (ctx.isInstanceAdmin(member))
			ctx.deny("instance_admin_service_account", member);
		const holder = await holdActiveServiceAccount(ctx.sql, serviceAccount);
		refusePluginServiceAccount(holder);
		const scope = scopeOf(ctx, requested);
		const createdAt = ctx.now();
		const expiresAt = expiryAfter(createdAt, requested.validDays);
		const calling = ctx.apiToken;
		if (calling !== null && !calling.scope.operations.isUnlimited())
			checkWithinCallingToken(ctx, calling, { member, scope, expiresAt });
		const issued = await issueApiToken(ctx, {
			holder: holder.id,
			scope,
			createdAt,
			expiresAt,
			createdByApiToken: null,
		});
		return { serviceAccount: holder.id, ...issued };
	},
	auditSubject: (_input, created) => ({
		...NO_AUDIT_SUBJECT,
		member: { kind: "service_account", id: created.serviceAccount },
		apiToken: created.id,
		apiTokenLimits: auditedLimitsOf(created),
	}),
});

const listedTokenRow = z.object({
	id: z.string(),
	created_at: z.date(),
	expires_at: z.date(),
	revoked_at: z.date().nullable(),
	operations: storedScopeList,
	workspaces: storedScopeList,
});

const listedTokens = newestFirstKeyset(
	"the list of API tokens",
	listedTokenRow,
	(row) => row.created_at,
);

const listedTokensOutput = z.object({
	apiTokens: z.array(
		z.object({
			id: z.string(),
			createdAt: z.iso.datetime(),
			expiresAt: z.iso.datetime(),
			revokedAt: z.iso.datetime().nullable(),
			...listedScope,
		}),
	),
	nextCursor: z.string().nullable(),
});

async function listApiTokensOf(
	ctx: InstanceContext,
	holder: ActorId,
	request: PageRequest,
): Promise<z.infer<typeof listedTokensOutput>> {
	const page = await pageOf(listedTokens, request, (after, upTo) => {
		const { at, id } = after ?? PAST_THE_NEWEST;
		return ctx.sql`
			SELECT id, created_at, expires_at, revoked_at, operations, workspaces
			FROM core.api_tokens
			WHERE service_account_id = ${holder}
				AND (created_at, id) < (${at}, ${id})
			ORDER BY created_at DESC, id DESC
			LIMIT ${upTo}`;
	});
	return {
		apiTokens: page.rows.map((row) => ({
			id: row.id,
			createdAt: row.created_at.toISOString(),
			expiresAt: row.expires_at.toISOString(),
			revokedAt: row.revoked_at?.toISOString() ?? null,
			operations: row.operations.toList(),
			workspaces: row.workspaces.toList(),
		})),
		nextCursor: page.nextCursor,
	};
}

export const listApiTokensOperation = defineInstanceOperation({
	name: "listApiTokens",
	kind: "query",
	right: apiTokenManage.name,
	input: newestFirstPageRequest,
	output: listedTokensOutput,
	errors: defineOperationErrors({
		...notAServiceAccountErrors,
		...invalidCursorErrors,
	}),
	execute: (request, ctx) => listApiTokensOf(ctx, holderOf(ctx), request),
});

export const listServiceAccountApiTokensOperation = defineInstanceOperation({
	name: "listServiceAccountApiTokens",
	kind: "query",
	right: serviceAccountManage.name,
	input: z.object({
		serviceAccount: actorIdInputSchema,
		...newestFirstPageRequestFields,
	}),
	output: listedTokensOutput,
	errors: defineOperationErrors({
		...serviceAccountNotFoundErrors,
		...invalidCursorErrors,
	}),
	execute: async ({ serviceAccount, ...request }, ctx) => {
		const holder = await getServiceAccount(ctx.sql, serviceAccount);
		return listApiTokensOf(ctx, holder.id, request);
	},
});

const revokedRow = z.object({ id: z.string(), revoked_at: z.date() });

const revokedTokenOutput = { id: z.string(), revokedAt: z.iso.datetime() };

async function revokeApiTokenOf(
	ctx: InstanceContext,
	holder: ActorId,
	id: string,
) {
	const rows = await ctx.sql`
		WITH RECURSIVE descendants AS (
			SELECT id FROM core.api_tokens WHERE id = ${id} AND service_account_id = ${holder}
			UNION ALL
			SELECT created.id FROM core.api_tokens created
			JOIN descendants ON created.created_by_api_token_id = descendants.id
		)
		UPDATE core.api_tokens
		SET revoked_at = COALESCE(revoked_at, ${ctx.now()})
		WHERE id IN (SELECT id FROM descendants)
		RETURNING id, revoked_at`;
	const revoked = z
		.array(revokedRow)
		.parse(rows)
		.find((row) => row.id === id);
	if (revoked === undefined)
		throw new OperationError(
			"not_found",
			"api_token_not_found",
			"the service account holds no API token with this id",
		);
	return { id, revokedAt: revoked.revoked_at.toISOString() };
}

export const revokeApiTokenOperation = defineInstanceOperation({
	name: "revokeApiToken",
	kind: "mutation",
	right: apiTokenManage.name,
	input: z.object({ id: z.uuid() }),
	output: z.object(revokedTokenOutput),
	errors: defineOperationErrors({
		...notAServiceAccountErrors,
		...apiTokenNotFoundErrors,
	}),
	execute: ({ id }, ctx) => revokeApiTokenOf(ctx, holderOf(ctx), id),
	auditSubject: ({ id }) => ({ ...NO_AUDIT_SUBJECT, apiToken: id }),
});

export const revokeServiceAccountApiTokenOperation = defineInstanceOperation({
	name: "revokeServiceAccountApiToken",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ serviceAccount: actorIdInputSchema, id: z.uuid() }),
	output: z.object({ serviceAccount: actorIdSchema, ...revokedTokenOutput }),
	errors: defineOperationErrors({
		...instanceAdminServiceAccountErrors,
		...serviceAccountNotFoundErrors,
		...apiTokenNotFoundErrors,
	}),
	execute: async ({ serviceAccount, id }, ctx) => {
		const member: Actor = { kind: "service_account", id: serviceAccount };
		if (ctx.isInstanceAdmin(member))
			ctx.deny("instance_admin_service_account", member);
		const holder = await getServiceAccount(ctx.sql, serviceAccount);
		const revoked = await revokeApiTokenOf(ctx, holder.id, id);
		return { serviceAccount: holder.id, ...revoked };
	},
	auditSubject: (_input, { serviceAccount, id }) => ({
		...NO_AUDIT_SUBJECT,
		member: { kind: "service_account", id: serviceAccount },
		apiToken: id,
	}),
});
