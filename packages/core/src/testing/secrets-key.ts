import { SecretsKey } from "../secrets-key.ts";

export const TEST_SECRETS_KEY = "dGVzdC1zZWNyZXRzLWtleS1vZi13b3JrYmVuY2gtMzI=";

export function testSecretsKey(): SecretsKey {
	return SecretsKey.fromBase64(TEST_SECRETS_KEY);
}
