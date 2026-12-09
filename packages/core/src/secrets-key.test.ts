import { describe, expect, test } from "bun:test";
import { UnopenableSecretError } from "@workbench/sdk";
import {
	InvalidSecretsKeyError,
	SECRET_NONCE_BYTES,
	SecretsKey,
} from "./secrets-key.ts";
import { countingRandomBytes } from "./testing/secrets-key.ts";

const KEY_TEXT = "c2VjcmV0cy1rZXktb2YtdGhpcy10ZXN0LTMyLWJ5dGU=";

const KEY = SecretsKey.fromBase64(KEY_TEXT, countingRandomBytes());

const OTHER_KEY = SecretsKey.fromBase64(
	"b3RoZXIta2V5LW9mLXRoaXMtdGVzdC0zMi1ieXRlcyE=",
	countingRandomBytes(),
);

const VALUE = "ghp_forge-token";

describe("a secrets key", () => {
	test("opens what it sealed under the same binding", () => {
		const sealed = KEY.seal(VALUE, "user:1:forge");

		expect(KEY.open(sealed, "user:1:forge")).toBe(VALUE);
	});

	test("seals the same value differently each time", () => {
		const first = KEY.seal(VALUE, "user:1:forge");
		const second = KEY.seal(VALUE, "user:1:forge");

		expect(Buffer.from(first.ciphertext)).not.toEqual(
			Buffer.from(second.ciphertext),
		);
	});

	test("seals with a nonce of 12 bytes drawn from the random bytes it was given", () => {
		const nonce = Uint8Array.from({ length: SECRET_NONCE_BYTES }, (_, i) => i);
		const key = SecretsKey.fromBase64(KEY_TEXT, (length) =>
			nonce.subarray(0, length),
		);

		const sealed = key.seal(VALUE, "user:1:forge");

		expect(sealed.nonce).toEqual(nonce);
		expect(key.open(sealed, "user:1:forge")).toBe(VALUE);
	});

	test("keeps the value out of the sealed bytes", () => {
		const sealed = KEY.seal(VALUE, "user:1:forge");

		expect(Buffer.from(sealed.ciphertext).toString("latin1")).not.toContain(
			VALUE,
		);
	});

	test.each([
		["another binding", KEY, "user:2:forge"],
		["another key", OTHER_KEY, "user:1:forge"],
	])("refuses to open a value under %s", (_case, key, binding) => {
		const sealed = KEY.seal(VALUE, "user:1:forge");

		expect(() => key.open(sealed, binding)).toThrow(UnopenableSecretError);
	});

	test("refuses to open a changed ciphertext", () => {
		const sealed = KEY.seal(VALUE, "user:1:forge");
		const changed = Uint8Array.from(sealed.ciphertext);
		changed[0] = (changed[0] ?? 0) ^ 1;

		expect(() =>
			KEY.open({ nonce: sealed.nonce, ciphertext: changed }, "user:1:forge"),
		).toThrow(UnopenableSecretError);
	});

	test.each([
		"",
		"c2VjcmV0cy1rZXktb2YtMTY=",
		"c2VjcmV0cy1rZXktb2YtdGhpcy10ZXN0LTMyLWJ5dGU",
		"secrets-key-of-this-test-32-byte",
	])("rejects %j as a key", (text) => {
		expect(() => SecretsKey.fromBase64(text, countingRandomBytes())).toThrow(
			InvalidSecretsKeyError,
		);
	});
});
