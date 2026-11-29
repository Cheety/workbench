import { describe, expect, test } from "bun:test";
import { OIDC_CALLBACK_PATH, OIDC_LOGIN_PATH } from "./config.ts";
import {
	answerOidcRequest,
	newOidcLoginChecks,
	OIDC_LOGIN_COOKIE,
} from "./oidc-api.ts";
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
	logInWithInvitation: () => Promise.reject(new UnexpectedSessionsCallError()),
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

type RecordingProvider = {
	readonly provider: OidcProvider;
	readonly redirectedWith: OidcLoginChecks[];
	readonly identifiedWith: OidcLoginChecks[];
};

function recordingProvider(): RecordingProvider {
	const redirectedWith: OidcLoginChecks[] = [];
	const identifiedWith: OidcLoginChecks[] = [];
	return {
		redirectedWith,
		identifiedWith,
		provider: {
			authorizationRedirect: async (checks) => {
				redirectedWith.push(checks);
				return { found: true, url: new URL(PROVIDER_URL) };
			},
			identify: async (_parameters, checks) => {
				identifiedWith.push(checks);
				return { identified: false, reason: "provider_error" };
			},
		},
	};
}

function loginCookieOf(response: Response): string {
	const [cookie] = response.headers.getSetCookie();
	return new Bun.Cookie(cookie ?? "").value;
}

async function startedLogins(count: number): Promise<OidcLoginChecks[]> {
	const { provider, redirectedWith } = recordingProvider();
	const randomBytes = countingRandomBytes();
	const oidc = {
		provider,
		newLoginChecks: () => newOidcLoginChecks(randomBytes),
	};
	for (let login = 0; login < count; login += 1)
		await answerOidcRequest(oidc, UNREACHED_SESSIONS, {
			request: new Request(`${INSTANCE_URL}${OIDC_LOGIN_PATH}`),
			path: OIDC_LOGIN_PATH,
			correlationId: `request-${login}`,
			logger: recordingLogger().logger,
		});
	return redirectedWith;
}

describe("the login checks of an OIDC login", () => {
	test("are three distinct secrets", async () => {
		const [checks] = await startedLogins(1);

		expect(
			new Set([checks?.state, checks?.nonce, checks?.codeVerifier]).size,
		).toBe(3);
	});

	test("differ from the checks of every other login", async () => {
		const logins = await startedLogins(2);

		expect(
			new Set(
				logins.flatMap(({ state, nonce, codeVerifier }) => [
					state,
					nonce,
					codeVerifier,
				]),
			).size,
		).toBe(6);
	});

	test("come back from the login cookie to the provider at the callback", async () => {
		const { provider, redirectedWith, identifiedWith } = recordingProvider();
		const randomBytes = countingRandomBytes();
		const oidc = {
			provider,
			newLoginChecks: () => newOidcLoginChecks(randomBytes),
		};
		const { logger } = recordingLogger();
		const started = await answerOidcRequest(oidc, UNREACHED_SESSIONS, {
			request: new Request(`${INSTANCE_URL}${OIDC_LOGIN_PATH}`),
			path: OIDC_LOGIN_PATH,
			correlationId: "request-start",
			logger,
		});
		const state = redirectedWith[0]?.state ?? "";
		const callback = new Request(
			`${INSTANCE_URL}${OIDC_CALLBACK_PATH}?code=code&state=${state}`,
			{
				headers: {
					Cookie: `${OIDC_LOGIN_COOKIE}=${loginCookieOf(started)}`,
				},
			},
		);

		await answerOidcRequest(oidc, UNREACHED_SESSIONS, {
			request: callback,
			path: OIDC_CALLBACK_PATH,
			correlationId: "request-callback",
			logger,
		});

		expect(identifiedWith).toEqual(redirectedWith);
	});
});
