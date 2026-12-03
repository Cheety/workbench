import { SecretsKey } from "../secrets-key.ts";

/** The secrets key of instances in tests, as SECRETS_KEY takes it. */
export const TEST_SECRETS_KEY = "dGVzdC1zZWNyZXRzLWtleS1vZi13b3JrYmVuY2gtMzI=";

export function testSecretsKey(): SecretsKey {
	return SecretsKey.fromBase64(TEST_SECRETS_KEY);
}
