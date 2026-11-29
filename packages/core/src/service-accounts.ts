import { defineRight } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { apiTokenHash } from "./api-tokens.ts";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { Secret } from "./config.ts";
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

export const MAX_SERVICE_ACCOUNT_NAME_LENGTH = 200;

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

export const createServiceAccountOperation = defineInstanceOperation({
	name: "createServiceAccount",
	kind: "mutation",
	right: serviceAccountManage.name,
	input: z.object({ name: serviceAccountNameSchema }),
	output: z.object({
		id: z.string(),
		name: z.string(),
		createdAt: z.iso.datetime(),
	}),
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
