import {
	type Actor,
	defineRight,
	type OperationContext,
	OperationError,
	SECRET_SCOPES,
	SECRETS_CAPABILITY,
	type SecretScope,
	SecretValue,
	type Sql,
	UndeclaredCapabilityError,
} from "@workbench/sdk";
import { z } from "zod";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import type { SecretsKey } from "./secrets-key.ts";

const MAX_SECRETS_OF_A_HOLDER = 100;

const MAX_SECRET_NAME_LENGTH = 100;

const MAX_SECRET_VALUE_LENGTH = 16_384;

const SECRET_NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

// The first key of the advisory lock on a holder, "secr" in ASCII. The
// shortcuts lock the same text `user:<id>` under their own first key; without
// it, setting a secret would wait for a shortcut of the same actor.
const SECRETS_LOCK_SPACE = 0x73656372;

export const personalSecretManage = defineRight({
	name: "core.personal-secret.manage",
	defaultRoles: [],
});

/** Whom a secret belongs to: the scope and, but for the instance, its holder. */
export type SecretHolder =
	| { readonly scope: "instance" }
	| { readonly scope: "workspace"; readonly workspace: string }
	| { readonly scope: "user"; readonly user: string }
	| { readonly scope: "service_account"; readonly serviceAccount: string };

type HolderColumns = {
	readonly workspace: string | null;
	readonly user: string | null;
	readonly serviceAccount: string | null;
};

function columnsOf(holder: SecretHolder): HolderColumns {
	const none = { workspace: null, user: null, serviceAccount: null };
	switch (holder.scope) {
		case "instance":
			return none;
		case "workspace":
			return { ...none, workspace: holder.workspace };
		case "user":
			return { ...none, user: holder.user };
		case "service_account":
			return { ...none, serviceAccount: holder.serviceAccount };
	}
}

/** The ID of the holder, empty for the instance, as the column `holder` derives it. */
function holderKeyOf(holder: SecretHolder): string {
	const { workspace, user, serviceAccount } = columnsOf(holder);
	return workspace ?? user ?? serviceAccount ?? "";
}

/**
 * The place a value is sealed for. Neither names nor IDs contain `:`, so no
 * two places share a binding.
 */
function bindingOf(holder: SecretHolder, name: string): string {
	return `${holder.scope}:${holderKeyOf(holder)}:${name}`;
}

function personalHolderOf(actor: Actor): SecretHolder {
	switch (actor.kind) {
		case "user":
			return { scope: "user", user: actor.id };
		case "service_account":
			return { scope: "service_account", serviceAccount: actor.id };
	}
}

/** The holder a scope means for the actor in the workspace, if any. */
function holderOf(
	scope: SecretScope,
	{ actor, workspace }: { readonly actor: Actor; readonly workspace: string },
): SecretHolder | undefined {
	switch (scope) {
		case "instance":
			return { scope };
		case "workspace":
			return { scope, workspace };
		case "user":
			return actor.kind === "user" ? { scope, user: actor.id } : undefined;
		case "service_account":
			return actor.kind === "service_account"
				? { scope, serviceAccount: actor.id }
				: undefined;
	}
}

type SecretReading = {
	readonly sql: Sql;
	readonly key: SecretsKey;
	readonly plugin: string;
	readonly capabilities: readonly string[];
	readonly actor: Actor;
	readonly workspace: string;
};

/** `ctx.findSecret` for an operation of the plugin, called by the actor in the workspace. */
export function secretFinderOf(
	reading: SecretReading,
): OperationContext["findSecret"] {
	return async (scope, name) => {
		if (!reading.capabilities.includes(SECRETS_CAPABILITY))
			throw new UndeclaredCapabilityError(reading.plugin, SECRETS_CAPABILITY);
		const holder = holderOf(scope, reading);
		if (holder === undefined) return null;
		const value = await findSecretValue(reading.sql, reading.key, {
			holder,
			name,
		});
		return value === undefined ? null : new SecretValue(value);
	};
}

const sealedRow = z.object({
	nonce: z.instanceof(Uint8Array),
	ciphertext: z.instanceof(Uint8Array),
});

/** The value of the secret under the name, or undefined if the holder has none. */
async function findSecretValue(
	sql: Sql,
	key: SecretsKey,
	{ holder, name }: { readonly holder: SecretHolder; readonly name: string },
): Promise<string | undefined> {
	const [row] = z
		.array(sealedRow)
		.max(1)
		.parse(
			await sql`
				SELECT nonce, ciphertext FROM core.secrets
				WHERE scope = ${holder.scope} AND holder = ${holderKeyOf(holder)}
					AND name = ${name}`,
		);
	if (row === undefined) return undefined;
	return key.open(row, bindingOf(holder, name));
}

export type KeptSecret = {
	readonly holder: SecretHolder;
	readonly name: string;
	readonly value: string;
	readonly at: Date;
};

/**
 * Stores the value encrypted under the name, replacing the holder's value
 * under it. Returns false, storing nothing, if the holder keeps the most
 * secrets already and none under the name.
 */
export async function keepSecret(
	sql: Sql,
	key: SecretsKey,
	{ id, secret }: { readonly id: string; readonly secret: KeptSecret },
): Promise<boolean> {
	const { holder, name, value, at } = secret;
	const { workspace, user, serviceAccount } = columnsOf(holder);
	const holderKey = holderKeyOf(holder);
	const { nonce, ciphertext } = key.seal(value, bindingOf(holder, name));
	await sql`
		SELECT pg_advisory_xact_lock(${SECRETS_LOCK_SPACE}, hashtext(${`${holder.scope}:${holderKey}`}))`;
	const stored = await sql`
		INSERT INTO core.secrets (id, scope, workspace_id, user_id, service_account_id, name, nonce, ciphertext, created_at, updated_at)
		SELECT ${id}, ${holder.scope}, ${workspace}::uuid, ${user}::uuid, ${serviceAccount}::uuid, ${name}, ${nonce}, ${ciphertext}, ${at}, ${at}
		WHERE (
			SELECT count(*) FROM core.secrets
			WHERE scope = ${holder.scope} AND holder = ${holderKey}
		) < ${MAX_SECRETS_OF_A_HOLDER}
			OR EXISTS (
				SELECT 1 FROM core.secrets
				WHERE scope = ${holder.scope} AND holder = ${holderKey} AND name = ${name}
			)
		ON CONFLICT ON CONSTRAINT secrets_once_per_holder_key
		DO UPDATE SET nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext, updated_at = EXCLUDED.updated_at
		RETURNING id`;
	return stored.length > 0;
}

const secretName = z
	.string()
	.max(MAX_SECRET_NAME_LENGTH)
	.regex(
		SECRET_NAME,
		"Not a secret name of lowercase letters and digits, separated by single dots, hyphens or underscores",
	);

const secretScope = z.enum(SECRET_SCOPES);

const listedSecret = z.object({
	name: z.string(),
	scope: secretScope,
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

const storedSecret = z.object({
	name: z.string(),
	scope: secretScope,
	created_at: z.date(),
	updated_at: z.date(),
});

export const listPersonalSecretsOperation = defineInstanceOperation({
	name: "listPersonalSecrets",
	kind: "query",
	right: personalSecretManage.name,
	input: z.object({}),
	output: z.object({ secrets: z.array(listedSecret) }),
	execute: async (_input, ctx) => {
		const holder = personalHolderOf(ctx.actor);
		const rows = z.array(storedSecret).parse(
			await ctx.sql`
				SELECT name, scope, created_at, updated_at FROM core.secrets
				WHERE scope = ${holder.scope} AND holder = ${holderKeyOf(holder)}
				ORDER BY name
				LIMIT ${MAX_SECRETS_OF_A_HOLDER}`,
		);
		return {
			secrets: rows.map((row) => ({
				name: row.name,
				scope: row.scope,
				createdAt: row.created_at.toISOString(),
				updatedAt: row.updated_at.toISOString(),
			})),
		};
	},
});

export const setPersonalSecretOperation = defineInstanceOperation({
	name: "setPersonalSecret",
	kind: "mutation",
	right: personalSecretManage.name,
	input: z.object({
		name: secretName,
		value: z
			.string()
			.min(1)
			.max(MAX_SECRET_VALUE_LENGTH)
			.refine(
				(value) => value.isWellFormed(),
				"Not well-formed Unicode text: a lone surrogate would not survive encryption",
			),
	}),
	output: z.object({
		name: z.string(),
		scope: secretScope,
		updatedAt: z.iso.datetime(),
	}),
	execute: async ({ name, value }, ctx) => {
		const holder = personalHolderOf(ctx.actor);
		const at = ctx.now();
		const isKept = await keepSecret(ctx.sql, ctx.secretsKey, {
			id: ctx.newId(),
			secret: { holder, name, value, at },
		});
		if (!isKept)
			throw new OperationError(
				"rejected",
				"too_many_secrets",
				`an actor keeps at most ${MAX_SECRETS_OF_A_HOLDER} personal secrets; remove one first`,
			);
		return { name, scope: holder.scope, updatedAt: at.toISOString() };
	},
	auditSubject: () => NO_AUDIT_SUBJECT,
});

export const removePersonalSecretOperation = defineInstanceOperation({
	name: "removePersonalSecret",
	kind: "mutation",
	right: personalSecretManage.name,
	input: z.object({ name: secretName }),
	output: z.object({ name: z.string() }),
	execute: async ({ name }, ctx) => {
		const holder = personalHolderOf(ctx.actor);
		await ctx.sql`
			DELETE FROM core.secrets
			WHERE scope = ${holder.scope} AND holder = ${holderKeyOf(holder)}
				AND name = ${name}`;
		return { name };
	},
	auditSubject: () => NO_AUDIT_SUBJECT,
});
