import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";
import {
	type FakeOidcProvider,
	type OidcSignIn,
	startFakeOidcProvider,
} from "./testing/fake-oidc-provider.ts";

const PASSWORD = "correct horse battery staple";

const START_PATH = "/api/session/oidc";

const SESSION_COOKIE = "__Host-workbench-session";

const LOGIN_COOKIE = "__Host-workbench-oidc-login";

const SUBJECT = "248289761001";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

type OidcInstance = {
	readonly api: ApiInstance;
	readonly provider: FakeOidcProvider;
};

async function startOidcInstance(): Promise<OidcInstance> {
	const provider = await startFakeOidcProvider(() => new Date());
	const api = await startApiInstance([], { oidcFetch: provider.fetch });
	instances.push(api);
	return { api, provider };
}

type StartedLogin = {
	readonly authorizationUrl: string;
	readonly loginCookie: string;
};

function cookieOf(response: Response, name: string): Bun.Cookie | undefined {
	return response.headers
		.getSetCookie()
		.map((header) => Bun.Cookie.parse(header))
		.find((cookie) => cookie.name === name);
}

async function startLogin(api: ApiInstance): Promise<StartedLogin> {
	const response = await fetch(`${api.url}${START_PATH}`, {
		redirect: "manual",
	});
	const cookie = cookieOf(response, LOGIN_COOKIE);
	return {
		authorizationUrl: response.headers.get("Location") ?? "",
		loginCookie: `${LOGIN_COOKIE}=${cookie?.value ?? ""}`,
	};
}

function returnToInstance(api: ApiInstance, callbackUrl: string): string {
	const { pathname, search } = new URL(callbackUrl);
	return `${api.url}${pathname}${search}`;
}

function callBack(
	api: ApiInstance,
	callbackUrl: string,
	loginCookie: string | null,
): Promise<Response> {
	return fetch(returnToInstance(api, callbackUrl), {
		redirect: "manual",
		headers: loginCookie === null ? {} : { Cookie: loginCookie },
	});
}

async function logInThroughProvider(
	{ api, provider }: OidcInstance,
	signIn: OidcSignIn,
): Promise<Response> {
	const login = await startLogin(api);
	const callbackUrl = await provider.signIn(login.authorizationUrl, signIn);
	return callBack(api, callbackUrl, login.loginCookie);
}

const shownSession = z.object({
	user: z.object({ id: z.string(), name: z.string() }),
});

async function sessionOf(
	api: ApiInstance,
	response: Response,
): Promise<Response> {
	const cookie = cookieOf(response, SESSION_COOKIE);
	return fetch(`${api.url}/api/session`, {
		headers: { Cookie: `${SESSION_COOKIE}=${cookie?.value ?? ""}` },
	});
}

const auditedLogin = z.object({
	result: z.string(),
	actor_id: z.string().nullable(),
	login_failure: z.string().nullable(),
});

async function auditedLogins(api: ApiInstance) {
	const rows = await api.database.sql`
		SELECT result, actor_id, login_failure FROM core.audit_entries ORDER BY occurred_at, id`;
	return z.array(auditedLogin).parse(rows);
}

describe("logging in through the OIDC provider", () => {
	test("opens a session for the user linked to the subject of the ID token", async () => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
		});

		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toBe("/");
		const session = await sessionOf(instance.api, response);
		expect(session.status).toBe(200);
		expect(shownSession.parse(await session.json()).user).toEqual({
			id: alice,
			name: "alice",
		});
		expect(await auditedLogins(instance.api)).toEqual([
			{ result: "logged_in", actor_id: alice, login_failure: null },
		]);
	});

	test("sends the browser to the provider with a login cookie only the instance reads, for ten minutes", async () => {
		const { api } = await startOidcInstance();

		const response = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});

		expect(response.status).toBe(303);
		expect(response.headers.get("Location")).toStartWith(
			"https://idp.example/realms/workbench/authorize?",
		);
		const cookie = cookieOf(response, LOGIN_COOKIE);
		expect({
			path: cookie?.path,
			maxAge: cookie?.maxAge,
			secure: cookie?.secure,
			httpOnly: cookie?.httpOnly,
			sameSite: cookie?.sameSite,
		}).toEqual({
			path: "/",
			maxAge: 600,
			secure: true,
			httpOnly: true,
			sameSite: "lax",
		});
	});

	test("refuses a subject linked to no user, without a session", async () => {
		const instance = await startOidcInstance();

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "oidc_identity_not_linked",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(await auditedLogins(instance.api)).toEqual([
			{ result: "login_failed", actor_id: null, login_failure: "unknown_user" },
		]);
	});
});

describe("a callback of the OIDC provider that does not belong to the login of the browser", () => {
	test("is rejected when its state is not the state of the login cookie, without asking the provider for tokens", async () => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);
		const own = await startLogin(instance.api);
		const foreign = await startLogin(instance.api);
		const callbackUrl = await instance.provider.signIn(
			foreign.authorizationUrl,
			{ subject: SUBJECT },
		);

		const response = await callBack(instance.api, callbackUrl, own.loginCookie);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_oidc_response",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(instance.provider.tokenRequests()).toBe(0);
		expect(await auditedLogins(instance.api)).toEqual([
			{
				result: "login_failed",
				actor_id: null,
				login_failure: "invalid_oidc_response",
			},
		]);
	});

	test("is rejected without the login cookie", async () => {
		const instance = await startOidcInstance();
		const login = await startLogin(instance.api);
		const callbackUrl = await instance.provider.signIn(login.authorizationUrl, {
			subject: SUBJECT,
		});

		const response = await callBack(instance.api, callbackUrl, null);

		expect(response.status).toBe(400);
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(instance.provider.tokenRequests()).toBe(0);
	});
});

describe("an ID token the instance cannot trust", () => {
	test.each([
		{ case: "a nonce of another login", forgery: { nonce: "other-nonce" } },
		{
			case: "a signature by a key the provider does not publish",
			forgery: { signingKey: "unpublished" },
		},
	] as const)("is rejected with $case", async ({ forgery }) => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
			...forgery,
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_oidc_response",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(await auditedLogins(instance.api)).toEqual([
			{
				result: "login_failed",
				actor_id: null,
				login_failure: "invalid_oidc_response",
			},
		]);
	});
});

describe("a login through an OIDC provider that does not cooperate", () => {
	test("ends with 502 when the provider answers with an error", async () => {
		const instance = await startOidcInstance();
		const login = await startLogin(instance.api);
		const callbackUrl = instance.provider.refuse(
			login.authorizationUrl,
			"access_denied",
		);

		const response = await callBack(
			instance.api,
			callbackUrl,
			login.loginCookie,
		);

		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({
			code: "oidc_provider_failed",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
	});

	test("ends with 502 when the provider cannot be reached", async () => {
		const api = await startApiInstance([], {
			oidcFetch: () => Promise.reject(new Error("connection refused")),
		});
		instances.push(api);

		const response = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});

		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({
			code: "oidc_provider_failed",
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "oidc provider failed",
				reason: "provider_unreachable",
			}),
		);
	});
});

describe("a login after the OIDC provider was unreachable", () => {
	test("reaches the provider again instead of keeping the failure", async () => {
		const provider = await startFakeOidcProvider(() => new Date());
		let isReachable = false;
		const api = await startApiInstance([], {
			oidcFetch: (url, init) =>
				isReachable
					? provider.fetch(url, init)
					: Promise.reject(new Error("connection refused")),
		});
		instances.push(api);
		await fetch(`${api.url}${START_PATH}`, { redirect: "manual" });
		isReachable = true;

		const response = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});

		expect(response.status).toBe(303);
	});
});

describe("an instance without OIDC configuration", () => {
	test("offers no login through a provider", async () => {
		const api = await startApiInstance([]);
		instances.push(api);

		const response = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});

		expect(response.status).toBe(404);
	});
});
