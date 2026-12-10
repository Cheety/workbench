import {
	createCipheriv,
	createDecipheriv,
	createSecretKey,
	type KeyObject,
} from "node:crypto";
import { UnopenableSecretError } from "@workbench/sdk";

const CIPHER = "aes-256-gcm";

export const SECRETS_KEY_BYTES = 32;

export const SECRET_NONCE_BYTES = 12;

export const SECRET_TAG_BYTES = 16;

const BASE64_OF_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;

const REDACTED = "[redacted]";

/**
 * Returns `length` fresh bytes from a cryptographically secure source; the
 * entry points fill it from the Web Crypto API.
 */
export type RandomBytes = (length: number) => Uint8Array;

export type SealedSecret = {
	readonly nonce: Uint8Array;
	readonly ciphertext: Uint8Array;
};

export class InvalidSecretsKeyError extends Error {
	constructor() {
		super(
			`the secrets key must be ${SECRETS_KEY_BYTES} bytes in base64, such as the output of openssl rand -base64 ${SECRETS_KEY_BYTES}`,
		);
		this.name = "InvalidSecretsKeyError";
	}
}

/** Whether `text` is a secrets key that `SecretsKey.fromBase64` accepts. */
export function isSecretsKeyText(text: string): boolean {
	return BASE64_OF_32_BYTES.test(text);
}

export class SecretsKey {
	readonly #key: KeyObject;
	readonly #randomBytes: RandomBytes;

	private constructor(key: KeyObject, randomBytes: RandomBytes) {
		this.#key = key;
		this.#randomBytes = randomBytes;
	}

	/** Each seal draws its nonce from `randomBytes`. */
	static fromBase64(text: string, randomBytes: RandomBytes): SecretsKey {
		if (!isSecretsKeyText(text)) throw new InvalidSecretsKeyError();
		return new SecretsKey(
			createSecretKey(Buffer.from(text, "base64")),
			randomBytes,
		);
	}

	seal(value: string, binding: string): SealedSecret {
		const nonce = this.#randomBytes(SECRET_NONCE_BYTES);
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
		} catch (error) {
			throw UnopenableSecretError.causedBy(error);
		}
	}

	toString(): string {
		return REDACTED;
	}

	toJSON(): string {
		return REDACTED;
	}
}
