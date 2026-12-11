/** The capability a plugin declares in `manifest.capabilities` to read secrets with `ctx.findSecret`. */
export const SECRETS_CAPABILITY = "secrets";

export const SECRET_SCOPES = [
	"instance",
	"workspace",
	"user",
	"service_account",
] as const;

/**
 * Whom a secret belongs to. `ctx.findSecret` checks only the requested scope
 * without falling back to another: `"workspace"` is the operation's workspace,
 * and `"user"` and `"service_account"` refer to the calling actor (returning
 * `null` when the actor is of the other kind).
 */
export type SecretScope = (typeof SECRET_SCOPES)[number];

/**
 * Thrown by `ctx.findSecret` when a stored secret cannot be decrypted because
 * the instance's secrets key differs from the one that encrypted it or the
 * stored row was altered.
 */
export class UnopenableSecretError extends Error {
	constructor() {
		super(
			"a stored secret could not be decrypted: the secrets key differs from the one that encrypted it, or the stored row was changed",
		);
		this.name = "UnopenableSecretError";
	}

	/**
	 * The error for a decryption that failed with `cause`. The message stays
	 * the same and names neither the key nor the value.
	 */
	static causedBy(cause: unknown): UnopenableSecretError {
		const error = new UnopenableSecretError();
		Object.defineProperty(error, "cause", { value: cause });
		return error;
	}
}

const REDACTED = "[redacted]";

/**
 * Holds a secret's plaintext so it is exposed only through `reveal()`;
 * `toString()` and `toJSON()` return `"[redacted]"`, and object inspection
 * shows no value.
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
