/** The capability a plugin declares to read secrets with `ctx.findSecret`. */
export const SECRETS_CAPABILITY = "secrets";

export const SECRET_SCOPES = [
	"instance",
	"workspace",
	"user",
	"service_account",
] as const;

/**
 * Whom a secret belongs to. A plugin asks for a secret in exactly one scope;
 * the core never falls back to another.
 */
export type SecretScope = (typeof SECRET_SCOPES)[number];

/** What `ctx.capability("secrets")` returns in `activate`. */
export type SecretsCapability = {
	readonly scopes: readonly SecretScope[];
};

/**
 * Thrown by `ctx.findSecret` when the stored value does not decrypt: the
 * secrets key of the instance differs from the one that encrypted it, or the
 * stored row was changed.
 */
export class UnopenableSecretError extends Error {
	constructor() {
		super(
			"a stored secret could not be decrypted: the secrets key differs from the one that encrypted it, or the stored row was changed",
		);
		this.name = "UnopenableSecretError";
	}
}

const REDACTED = "[redacted]";

/**
 * The value of a secret. It hands out the value only through `reveal()`;
 * JSON and string show `[redacted]`, inspection no value.
 */
export class SecretValue {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	reveal(): string {
		return this.#value;
	}

	toString(): string {
		return REDACTED;
	}

	toJSON(): string {
		return REDACTED;
	}
}
