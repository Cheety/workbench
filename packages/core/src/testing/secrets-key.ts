import { type RandomBytes, SecretsKey } from "../secrets-key.ts";

export const TEST_SECRETS_KEY = "dGVzdC1zZWNyZXRzLWtleS1vZi13b3JrYmVuY2gtMzI=";

/**
 * Random bytes for tests that differ on every draw: the n-th draw holds n as a
 * big-endian number in its last four bytes, so seals under one key never
 * share a nonce.
 */
export function countingRandomBytes(): RandomBytes {
	let draws = 0;
	return (length) => {
		draws += 1;
		const bytes = new Uint8Array(length);
		new DataView(bytes.buffer).setUint32(length - 4, draws);
		return bytes;
	};
}

export function testSecretsKey(): SecretsKey {
	return SecretsKey.fromBase64(TEST_SECRETS_KEY, countingRandomBytes());
}
