import { describe, expect, test } from "bun:test";
import { OIDC_LOGIN_PATH } from "./config.ts";
import { answerOidcRequest, newOidcLoginChecks } from "./oidc-api.ts";
import type { OidcLoginChecks, OidcProvider } from "./oidc-provider.ts";
import type { Sessions } from "./sessions.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const INSTANCE_URL = "https://workbench.example";

const PROVIDER_URL = "https://provider.example/authorize";

class UnexpectedSessionsCallError extends Error {
	constructor() {
		super("the OIDC login reached the sessions before identifying anyone");
		this.name = "UnexpectedSessionsCallError";
	}
}

const UNREACHED_SESSIONS: Sessions = {
	logIn: () => Promise.reject(new UnexpectedSessionsCallError()),
	logInWithOidcIdentity: () =>
		Promise.reject(new UnexpectedSessionsCallError()),
	refuseOidcResponse: () => Promise.reject(new UnexpectedSessionsCallError()),
	redeemInvitation: () => Promise.reject(new UnexpectedSessionsCallError()),
	authenticate: () => Promise.reject(new UnexpectedSessionsCallError()),
	logOut: () => Promise.reject(new UnexpectedSessionsCallError()),
};

function countingRandomBytes(): (length: number) => Uint8Array {
	let draws = 0;
	return (length) => {
		draws += 1;
		return new Uint8Array(length).fill(draws);
	};
}

async function checksOfAStartedLogin(): Promise<OidcLoginChecks | undefined> {
	const redirectedWith: OidcLoginChecks[] = [];
	const provider: OidcProvider = {
		authorizationRedirect: async (checks) => {
			redirectedWith.push(checks);
			return { found: true, url: new URL(PROVIDER_URL) };
		},
		identify: async () => ({ identified: false, reason: "provider_error" }),
	};
	const randomBytes = countingRandomBytes();
	await answerOidcRequest(
		{ provider, newLoginChecks: () => newOidcLoginChecks(randomBytes) },
		UNREACHED_SESSIONS,
		{
			request: new Request(`${INSTANCE_URL}${OIDC_LOGIN_PATH}`),
			path: OIDC_LOGIN_PATH,
			correlationId: "request-1",
			logger: recordingLogger().logger,
		},
	);
	return redirectedWith[0];
}

describe("the login checks of an OIDC login", () => {
	test("are three distinct secrets", async () => {
		const checks = await checksOfAStartedLogin();

		expect(
			new Set([checks?.state, checks?.nonce, checks?.codeVerifier]).size,
		).toBe(3);
	});
});
