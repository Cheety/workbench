import {
	createCipheriv,
	createDecipheriv,
	createSecretKey,
	type KeyObject,
	randomBytes,
} from "node:crypto";

const CIPHER = "aes-256-gcm";

export const SECRETS_KEY_BYTES = 32;

/** The length of a nonce of AES-GCM in bytes. */
export const SECRET_NONCE_BYTES = 12;

/** The length of the authentication tag that ends each ciphertext, in bytes. */
export const SECRET_TAG_BYTES = 16;

const BASE64_OF_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;

const REDACTED = "[redacted]";

export type SealedSecret = {
	readonly nonce: Uint8Array;
	/** The ciphertext followed by the authentication tag. */
	readonly ciphertext: Uint8Array;
};

export class UnopenableSecretError extends Error {
	constructor() {
		super(
			"a stored secret could not be decrypted: the secrets key differs from the one that encrypted it, or the stored row was changed",
		);
		this.name = "UnopenableSecretError";
	}
}

export class InvalidSecretsKeyError extends Error {
	constructor() {
		super(
			`the secrets key must be ${SECRETS_KEY_BYTES} bytes in base64, such as the output of openssl rand -base64 ${SECRETS_KEY_BYTES}`,
		);
		this.name = "InvalidSecretsKeyError";
	}
}

/**
 * The key of the instance that encrypts secrets with AES-256-GCM. It never
 * renders its bytes: JSON and string show `[redacted]`, inspection no bytes.
 */
export class SecretsKey {
	readonly #key: KeyObject;

	private constructor(key: KeyObject) {
		this.#key = key;
	}

	/** Throws InvalidSecretsKeyError unless the text is 32 bytes in base64. */
	static fromBase64(text: string): SecretsKey {
		if (!BASE64_OF_32_BYTES.test(text)) throw new InvalidSecretsKeyError();
		return new SecretsKey(createSecretKey(Buffer.from(text, "base64")));
	}

	/**
	 * Encrypts the value with a fresh random nonce. The binding names where the
	 * value is stored; `open` only succeeds with the same binding, so a sealed
	 * value moved to another row does not decrypt.
	 */
	seal(value: string, binding: string): SealedSecret {
		// Not injected like other randomness: a nonce that repeats under one key
		// breaks AES-GCM, so no caller, not even a test, may choose it.
		const nonce = randomBytes(SECRET_NONCE_BYTES);
		const cipher = createCipheriv(CIPHER, this.#key, nonce, {
			authTagLength: SECRET_TAG_BYTES,
		});
		cipher.setAAD(Buffer.from(binding, "utf8"));
		const ciphertext = Buffer.concat([
			cipher.update(value, "utf8"),
			cipher.final(),
			cipher.getAuthTag(),
		]);
		return { nonce, ciphertext };
	}

	/** Throws UnopenableSecretError if key, binding or bytes do not match. */
	open(sealed: SealedSecret, binding: string): string {
		const { nonce, ciphertext } = sealed;
		if (
			nonce.length !== SECRET_NONCE_BYTES ||
			ciphertext.length < SECRET_TAG_BYTES
		)
			throw new UnopenableSecretError();
		const tagStart = ciphertext.length - SECRET_TAG_BYTES;
		try {
			const decipher = createDecipheriv(CIPHER, this.#key, nonce, {
				authTagLength: SECRET_TAG_BYTES,
			});
			decipher.setAAD(Buffer.from(binding, "utf8"));
			decipher.setAuthTag(ciphertext.subarray(tagStart));
			return Buffer.concat([
				decipher.update(ciphertext.subarray(0, tagStart)),
				decipher.final(),
			]).toString("utf8");
		} catch {
			throw new UnopenableSecretError();
		}
	}

	toString(): string {
		return REDACTED;
	}

	toJSON(): string {
		return REDACTED;
	}
}
