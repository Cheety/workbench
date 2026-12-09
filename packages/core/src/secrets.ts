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
	UnopenableSecretError,
} from "@workbench/sdk";
import { z } from "zod";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { Secret } from "./config.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import type { SecretsKey } from "./secrets-key.ts";

export const MAX_SECRETS_OF_A_HOLDER = 100;

const MAX_SECRET_NAME_LENGTH = 100;

const MAX_SECRET_VALUE_LENGTH = 16_384;

const SECRET_NAME = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

const SECRETS_LOCK_SPACE = 0x73656372;

export const personalSecretManage = defineRight({
	name: "core.personal-secret.manage",
	defaultRoles: [],
});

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

function holderKeyOf(holder: SecretHolder): string {
	const { workspace, user, serviceAccount } = columnsOf(holder);
	return workspace ?? user ?? serviceAccount ?? "";
}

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
		case "service_account":
			return actor.kind === scope ? personalHolderOf(actor) : undefined;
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

const namedSealedRow = sealedRow.extend({ name: z.string() });

/** A secret of the instance as read: its value, or that the key cannot open it. */
export type InstanceSecretReading =
	| { readonly kind: "opened"; readonly secret: Secret }
	| { readonly kind: "unopenable" };

/**
 * Reads the secrets of the instance under `names` in one query and opens each
 * on its own, so a secret sealed under another key spoils only its own entry;
 * a missing name is absent from the map.
 */
export async function findInstanceSecretReadings(
	sql: Sql,
	key: SecretsKey,
	names: readonly string[],
): Promise<ReadonlyMap<string, InstanceSecretReading>> {
	if (names.length === 0) return new Map();
	const holder: SecretHolder = { scope: "instance" };
	const rows = z.array(namedSealedRow).parse(
		await sql`
			SELECT name, nonce, ciphertext FROM core.secrets
			WHERE scope = ${holder.scope} AND holder = ${holderKeyOf(holder)}
				AND name IN (SELECT jsonb_array_elements_text(${JSON.stringify(names)}::text::jsonb))`,
	);
	return new Map(
		rows.map(({ name, nonce, ciphertext }) => [
			name,
			openedOrUnopenable(key, { nonce, ciphertext }, bindingOf(holder, name)),
		]),
	);
}

function openedOrUnopenable(
	key: SecretsKey,
	sealed: z.infer<typeof sealedRow>,
	binding: string,
): InstanceSecretReading {
	try {
		return { kind: "opened", secret: new Secret(key.open(sealed, binding)) };
	} catch (error) {
		if (error instanceof UnopenableSecretError) return { kind: "unopenable" };
		throw error;
	}
}

/**
 * Reads the secrets of the instance under `names`; a missing name is absent
 * from the map. Throws `UnopenableSecretError` if the key cannot open one.
 */
export async function findInstanceSecrets(
	sql: Sql,
	key: SecretsKey,
	names: readonly string[],
): Promise<ReadonlyMap<string, Secret>> {
	const readings = await findInstanceSecretReadings(sql, key, names);
	return new Map(
		[...readings].map(([name, reading]) => {
			if (reading.kind === "unopenable") throw new UnopenableSecretError();
			return [name, reading.secret];
		}),
	);
}

export type KeptSecret = {
	readonly holder: SecretHolder;
	readonly name: string;
	readonly value: string;
	readonly at: Date;
};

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
