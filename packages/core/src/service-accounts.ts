import {
	type Actor,
	type ActorId,
	actorId,
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import {
	actorIdInputSchema,
	actorIdSchema,
	isUuidActorId,
} from "./actor-id.ts";
import { apiTokenHash } from "./api-tokens.ts";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { Secret } from "./config.ts";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { quote } from "./quote.ts";
import { revokeChannelAccess } from "./realtime.ts";
import { expiryAfter } from "./valid-days.ts";

export type NewServiceAccount = {
	readonly name: string;
	readonly validDays: number;
};

export type ServiceAccountSources = {
	readonly now: () => Date;
	readonly newId: () => string;
	readonly newToken: () => Secret;
};

export type IssuedToken = {
	readonly serviceAccountId: ActorId;
	readonly token: Secret;
	readonly expiresAt: Date;
};

export const MAX_VALID_DAYS = 3650;

const MAX_SERVICE_ACCOUNT_NAME_LENGTH = 200;

export const serviceAccountNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(MAX_SERVICE_ACCOUNT_NAME_LENGTH);

export class InvalidValidDaysError extends Error {
	constructor(validDays: number) {
		super(
			`a token is valid for a whole number of days from 1 to ${MAX_VALID_DAYS}, not ${validDays}`,
		);
		this.name = "InvalidValidDaysError";
	}
}

export function checkValidDays(validDays: number): void {
	if (
		!Number.isInteger(validDays) ||
		validDays < 1 ||
		validDays > MAX_VALID_DAYS
	)
		throw new InvalidValidDaysError(validDays);
}

type InsertedServiceAccount = {
	readonly id: string;
	readonly name: string;
	readonly createdAt: Date;
};

async function insertServiceAccount(
	sql: Sql,
	account: InsertedServiceAccount,
): Promise<void> {
	await sql`
		INSERT INTO core.service_accounts (id, name, created_at)
		VALUES (${account.id}, ${account.name}, ${account.createdAt})`;
}

export async function createServiceAccount(
	sql: SQL,
	account: NewServiceAccount,
	sources: ServiceAccountSources,
): Promise<IssuedToken> {
	checkValidDays(account.validDays);
	const serviceAccountId = actorId(sources.newId());
	const tokenId = sources.newId();
	const token = sources.newToken();
	const createdAt = sources.now();
	const expiresAt = expiryAfter(createdAt, account.validDays);
	await sql.begin(async (transaction) => {
		await insertServiceAccount(transaction, {
			id: serviceAccountId,
			name: account.name,
			createdAt,
		});
		await transaction`INSERT INTO core.api_tokens (id, service_account_id, token_hash, created_at, expires_at) VALUES (${tokenId}, ${serviceAccountId}, ${apiTokenHash(token.reveal())}, ${createdAt}, ${expiresAt})`;
	});
	return { serviceAccountId, token, expiresAt };
}

export const serviceAccountManage = defineRight({
	name: "core.service-account.manage",
	defaultRoles: [],
});

const describedServiceAccount = z.object({
	id: actorIdSchema,
	name: z.string(),
	plugin: z.string().nullable(),
	createdAt: z.iso.datetime(),
	deactivatedAt: z.iso.datetime().nullable(),
});

type DescribedServiceAccount = z.infer<typeof describedServiceAccount>;

const storedServiceAccount = z.object({
	id: actorIdSchema,
	name: z.string(),
	plugin: z.string().nullable(),
	created_at: z.date(),
	deactivated_at: z.date().nullable(),
});

type StoredServiceAccount = z.infer<typeof storedServiceAccount>;

function describeServiceAccount(
	stored: StoredServiceAccount,
): DescribedServiceAccount {
	return {
		id: stored.id,
		name: stored.name,
		plugin: stored.plugin,
		createdAt: stored.created_at.toISOString(),
		deactivatedAt: stored.deactivated_at?.toISOString() ?? null,
	};
}

function serviceAccountNotFound(): OperationError {
	return new OperationError(
		"not_found",
		"service_account_not_found",
		"no service account has this id",
	);
}

function onlyServiceAccountOf(rows: readonly unknown[]): StoredServiceAccount {
	const [found] = z.array(storedServiceAccount).max(1).parse(rows);
	if (found === undefined) throw serviceAccountNotFound();
	return found;
}

const serviceAccountId = z.guid();

export async function getServiceAccount(
	sql: Sql,
	id: ActorId,
): Promise<StoredServiceAccount> {
	return onlyServiceAccountOf(
		await sql`
			SELECT id, name, plugin, created_at, deactivated_at
			FROM core.service_accounts
			WHERE id = ${id}`,
	);
}

const deactivationRow = z.object({ deactivated_at: z.date().nullable() });

export async function isDeactivatedOrMissingServiceAccount(
	sql: Sql,
	id: ActorId,
): Promise<boolean> {
	if (!isUuidActorId(id)) return true;
	const [found] = z
		.array(deactivationRow)
		.max(1)
		.parse(
			await sql`
				SELECT deactivated_at
				FROM core.service_accounts
				WHERE id = ${id}
				FOR SHARE`,
		);
	return found === undefined || found.deactivated_at !== null;
}

export async function holdActiveServiceAccount(
	sql: Sql,
	id: string,
): Promise<StoredServiceAccount> {
	if (!serviceAccountId.safeParse(id).success) throw serviceAccountNotFound();
	const held = onlyServiceAccountOf(
		await sql`
			SELECT id, name, plugin, created_at, deactivated_at
			FROM core.service_accounts
			WHERE id = ${id}
			FOR SHARE`,
	);
	if (held.deactivated_at !== null)
		throw new OperationError(
			"rejected",
			"service_account_deactivated",
			"the service account is deactivated and gets no further API token or membership",
		);
	return held;
}

export function refusePluginServiceAccount(
	account: Pick<StoredServiceAccount, "plugin">,
): void {
	if (account.plugin !== null)
		throw new OperationError(
			"rejected",
			"plugin_service_account",
			`the service account belongs to the plugin ${quote(account.plugin)}; it gets no API token and is not deactivated, and the instance admin manages only its memberships`,
		);
}

const affectedServiceAccount = (
	_input: unknown,
	{ id }: DescribedServiceAccount,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	member: { kind: "service_account", id },
});

export const serviceAccountNotFoundErrors = defineOperationErrors({
	service_account_not_found: {
		kind: "not_found",
		description: "no service account has this id",
	},
});

export const activeServiceAccountErrors = defineOperationErrors({
	...serviceAccountNotFoundErrors,
	service_account_deactivated: {
		kind: "rejected",
		description:
			"the service account is deactivated and gets no further API token or membership",
	},
});

export const pluginServiceAccountErrors = defineOperationErrors({
	plugin_service_account: {
		kind: "rejected",
		description:
			"the service account belongs to a plugin and gets no API token and is not deactivated",
	},
});

export const instanceAdminServiceAccountErrors = defineOperationErrors({
	instance_admin_service_account: {
		kind: "rejected",
		description:
			"a service account that is an instance admin is not managed through this operation",
	},
});

export const createServiceAccountOperation = defineInstanceOperation({
	name: "createServiceAccount",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ name: serviceAccountNameSchema }),
	output: describedServiceAccount,
	errors: defineOperationErrors({}),
	execute: async ({ name }, ctx) => {
		const id = actorId(ctx.newId());
		const createdAt = ctx.now();
		await insertServiceAccount(ctx.sql, { id, name, createdAt });
		return {
			id,
			name,
			plugin: null,
			source: null,
			pluginData: null,
			createdAt: createdAt.toISOString(),
			deactivatedAt: null,
		};
	},
	auditSubject: affectedServiceAccount,
});

export const renameServiceAccountOperation = defineInstanceOperation({
	name: "renameServiceAccount",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({
		serviceAccount: actorIdInputSchema,
		name: serviceAccountNameSchema,
	}),
	output: describedServiceAccount,
	errors: serviceAccountNotFoundErrors,
	execute: async ({ serviceAccount, name }, ctx) =>
		describeServiceAccount(
			onlyServiceAccountOf(
				await ctx.sql`
					UPDATE core.service_accounts
					SET name = ${name}
					WHERE id = ${serviceAccount}
					RETURNING id, name, plugin, created_at, deactivated_at`,
			),
		),
	auditSubject: affectedServiceAccount,
});

export const deactivateServiceAccountOperation = defineInstanceOperation({
	name: "deactivateServiceAccount",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ serviceAccount: actorIdInputSchema }),
	output: describedServiceAccount,
	errors: defineOperationErrors({
		...instanceAdminServiceAccountErrors,
		...serviceAccountNotFoundErrors,
		...pluginServiceAccountErrors,
	}),
	execute: async ({ serviceAccount }, ctx) => {
		const member: Actor = { kind: "service_account", id: serviceAccount };
		if (ctx.isInstanceAdmin(member))
			ctx.deny("instance_admin_service_account", member);
		refusePluginServiceAccount(
			await getServiceAccount(ctx.sql, serviceAccount),
		);
		const deactivated = onlyServiceAccountOf(
			await ctx.sql`
				UPDATE core.service_accounts
				SET deactivated_at = COALESCE(deactivated_at, ${ctx.now()})
				WHERE id = ${serviceAccount}
				RETURNING id, name, plugin, created_at, deactivated_at`,
		);
		await ctx.sql`
			UPDATE core.api_tokens
			SET revoked_at = service_accounts.deactivated_at
			FROM core.service_accounts
			WHERE service_accounts.id = api_tokens.service_account_id
				AND api_tokens.service_account_id = ${deactivated.id}
				AND api_tokens.revoked_at IS NULL
				AND api_tokens.expires_at > service_accounts.deactivated_at`;
		await revokeChannelAccess(ctx.sql, { kind: "actor", actor: member });
		return describeServiceAccount(deactivated);
	},
	auditSubject: affectedServiceAccount,
});

const listedServiceAccounts = newestFirstKeyset(
	"the list of service accounts",
	storedServiceAccount,
	(row) => row.created_at,
);

export const listServiceAccountsOperation = defineInstanceOperation({
	name: "listServiceAccounts",
	kind: "query",
	right: serviceAccountManage.name,
	input: newestFirstPageRequest,
	output: z.object({
		serviceAccounts: z.array(describedServiceAccount),
		nextCursor: z.string().nullable(),
	}),
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(listedServiceAccounts, request, (after, upTo) => {
			const { at, id } = after ?? PAST_THE_NEWEST;
			return ctx.sql`
				SELECT id, name, plugin, created_at, deactivated_at
				FROM core.service_accounts
				WHERE (created_at, id) < (${at}, ${id})
				ORDER BY created_at DESC, id DESC
				LIMIT ${upTo}`;
		});
		return {
			serviceAccounts: page.rows.map(describeServiceAccount),
			nextCursor: page.nextCursor,
		};
	},
});
