import { defineRight, OperationError, type Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { apiTokenHash } from "./api-tokens.ts";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { Secret } from "./config.ts";
import { type Keyset, pageOf, pageRequestSchema } from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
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
	readonly serviceAccountId: string;
	readonly token: Secret;
	readonly expiresAt: Date;
};

export const MAX_VALID_DAYS = 3650;

const MAX_SERVICE_ACCOUNT_NAME_LENGTH = 200;

const MAX_CURSOR_LENGTH = 200;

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

export async function createServiceAccount(
	sql: SQL,
	account: NewServiceAccount,
	sources: ServiceAccountSources,
): Promise<IssuedToken> {
	checkValidDays(account.validDays);
	const serviceAccountId = sources.newId();
	const tokenId = sources.newId();
	const token = sources.newToken();
	const createdAt = sources.now();
	const expiresAt = expiryAfter(createdAt, account.validDays);
	await sql.begin(async (transaction) => {
		await transaction`INSERT INTO core.service_accounts (id, name, created_at) VALUES (${serviceAccountId}, ${account.name}, ${createdAt})`;
		await transaction`INSERT INTO core.api_tokens (id, service_account_id, token_hash, created_at, expires_at) VALUES (${tokenId}, ${serviceAccountId}, ${apiTokenHash(token.reveal())}, ${createdAt}, ${expiresAt})`;
	});
	return { serviceAccountId, token, expiresAt };
}

export const serviceAccountManage = defineRight({
	name: "core.service-account.manage",
	defaultRoles: [],
});

const describedServiceAccount = z.object({
	id: z.string(),
	name: z.string(),
	createdAt: z.iso.datetime(),
});

const storedServiceAccount = z.object({ id: z.string() });

export async function getServiceAccount(
	sql: Sql,
	id: string,
): Promise<z.infer<typeof storedServiceAccount>> {
	const [found] = z
		.array(storedServiceAccount)
		.max(1)
		.parse(await sql`SELECT id FROM core.service_accounts WHERE id = ${id}`);
	if (found === undefined)
		throw new OperationError(
			"not_found",
			"service_account_not_found",
			"no service account has this id",
		);
	return found;
}

export const createServiceAccountOperation = defineInstanceOperation({
	name: "createServiceAccount",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ name: serviceAccountNameSchema }),
	output: describedServiceAccount,
	execute: async ({ name }, ctx) => {
		const id = ctx.newId();
		const createdAt = ctx.now();
		await ctx.sql`
			INSERT INTO core.service_accounts (id, name, created_at)
			VALUES (${id}, ${name}, ${createdAt})`;
		return { id, name, createdAt: createdAt.toISOString() };
	},
	auditSubject: (_input, { id }) => ({
		...NO_AUDIT_SUBJECT,
		member: { kind: "service_account", id },
	}),
});

const listedServiceAccountRow = z.object({
	id: z.string(),
	name: z.string(),
	created_at: z.date(),
});

type ServiceAccountPosition = {
	readonly createdAt: Date;
	readonly id: string;
};

const listedServiceAccounts: Keyset<
	z.infer<typeof listedServiceAccountRow>,
	ServiceAccountPosition
> = {
	list: "the list of service accounts",
	row: listedServiceAccountRow,
	position: z
		.tuple([z.iso.datetime(), z.guid()])
		.transform(([createdAt, id]) => ({ createdAt: new Date(createdAt), id })),
	positionOf: (row) => ({ createdAt: row.created_at, id: row.id }),
	encode: ({ createdAt, id }) => [createdAt.toISOString(), id],
};

const PAST_THE_NEWEST_SERVICE_ACCOUNT: ServiceAccountPosition = {
	createdAt: new Date(8_640_000_000_000_000),
	id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
};

export const listServiceAccountsOperation = defineInstanceOperation({
	name: "listServiceAccounts",
	kind: "query",
	right: serviceAccountManage.name,
	input: pageRequestSchema(MAX_CURSOR_LENGTH),
	output: z.object({
		serviceAccounts: z.array(describedServiceAccount),
		nextCursor: z.string().nullable(),
	}),
	execute: async (request, ctx) => {
		const page = await pageOf(listedServiceAccounts, request, (after, upTo) => {
			const { createdAt, id } = after ?? PAST_THE_NEWEST_SERVICE_ACCOUNT;
			return ctx.sql`
				SELECT id, name, created_at
				FROM core.service_accounts
				WHERE (created_at, id) < (${createdAt}, ${id})
				ORDER BY created_at DESC, id DESC
				LIMIT ${upTo}`;
		});
		return {
			serviceAccounts: page.rows.map((row) => ({
				id: row.id,
				name: row.name,
				createdAt: row.created_at.toISOString(),
			})),
			nextCursor: page.nextCursor,
		};
	},
});
