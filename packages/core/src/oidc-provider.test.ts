import { describe, expect, test } from "bun:test";
import { Secret } from "./config.ts";
import { connectOidcProvider, type OidcFetch } from "./oidc-provider.ts";

const SHORT_TIMEOUT_MS = 20;

const CONFIG = {
	issuer: "https://provider.example",
	clientId: "workbench",
	clientSecret: new Secret("client-secret"),
	redirectUrl: new URL("https://workbench.example/api/session/oidc/callback"),
};

const CHECKS = {
	state: "state",
	nonce: "nonce",
	codeVerifier: "verifier-of-at-least-forty-three-characters-x",
};

const silentFetch: OidcFetch = (_url, init) =>
	new Promise((_resolve, reject) => {
		init.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
			once: true,
		});
	});

describe("a provider that does not answer within the timeout", () => {
	test("leaves the login without a redirect because it is unreachable", async () => {
		const provider = connectOidcProvider(CONFIG, {
			fetch: silentFetch,
			timeoutMs: SHORT_TIMEOUT_MS,
		});

		const redirection = await provider.authorizationRedirect(CHECKS);

		expect(redirection).toEqual({
			found: false,
			reason: "provider_unreachable",
		});
	});
});
