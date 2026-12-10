export const SECRETS_CAPABILITY = "secrets";

export const SECRET_SCOPES = [
	"instance",
	"workspace",
	"user",
	"service_account",
] as const;

export type SecretScope = (typeof SECRET_SCOPES)[number];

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
