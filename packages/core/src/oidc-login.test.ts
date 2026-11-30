import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";
import {
	type FakeOidcProvider,
	type OidcResponseForgery,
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

async function logInWithForgedResponse(
	{ api, provider }: OidcInstance,
	forgery: OidcResponseForgery,
): Promise<Response> {
	const login = await startLogin(api);
	const callbackUrl = await provider.signInForged(
		login.authorizationUrl,
		{ subject: SUBJECT },
		forgery,
	);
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

async function userOf(
	api: ApiInstance,
	response: Response,
): Promise<z.infer<typeof shownSession>["user"]> {
	const session = await sessionOf(api, response);
	return shownSession.parse(await session.json()).user;
}

async function usersNamed(api: ApiInstance): Promise<string[]> {
	const rows = await api.database
		.sql`SELECT name FROM core.users ORDER BY name`;
	return z
		.array(z.object({ name: z.string() }))
		.parse(rows)
		.map(({ name }) => name);
}

async function linkedSubjects(api: ApiInstance): Promise<string[]> {
	const rows = await api.database.sql`SELECT subject FROM core.oidc_identities`;
	return z
		.array(z.object({ subject: z.string() }))
		.parse(rows)
		.map(({ subject }) => subject);
}

const instanceAuditPage = z.object({
	entries: z.array(
		z.object({
			result: z.string(),
			actor: z.object({ kind: z.string(), id: z.string() }).nullable(),
			reason: z.string().optional(),
		}),
	),
	nextCursor: z.null(),
});

async function instanceAuditOf(api: ApiInstance): Promise<unknown> {
	const admin = await api.issueInstanceAdminToken();
	const response = await api.post(
		"/api/operations/core.listInstanceAuditEntries",
		JSON.stringify({ limit: 100, cursor: null }),
		{ Authorization: `Bearer ${admin.token}` },
	);
	return response.json();
}

async function auditedLogins(api: ApiInstance) {
	return instanceAuditPage
		.parse(await instanceAuditOf(api))
		.entries.toReversed();
}

async function lockUsers(api: ApiInstance): Promise<() => Promise<void>> {
	const blocker = new SQL(api.database.url, { max: 1 });
	const connection = await blocker.reserve();
	await connection`BEGIN`;
	await connection`LOCK TABLE core.users IN SHARE ROW EXCLUSIVE MODE`;
	return async () => {
		await connection`COMMIT`;
		connection.release();
		await blocker.close();
	};
}

const MOST_LOCK_POLLS = 1000;

class SessionsNotWaitingError extends Error {
	constructor(expected: number, waiting: number) {
		super(
			`expected ${expected} sessions to wait for a lock, but ${waiting} did after ${MOST_LOCK_POLLS} polls`,
		);
		this.name = "SessionsNotWaitingError";
	}
}

async function untilSessionsWaitForALock(
	observer: SQL,
	count: number,
): Promise<void> {
	let waiting: unknown[] = [];
	for (let polls = 0; polls < MOST_LOCK_POLLS; polls += 1) {
		waiting = await observer`
			SELECT FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`;
		if (waiting.length >= count) return;
	}
	throw new SessionsNotWaitingError(count, waiting.length);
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
			{ result: "logged_in", actor: { kind: "user", id: alice } },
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

	test("creates a user for an identity linked to no user and opens a session for it", async () => {
		const instance = await startOidcInstance();

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
			preferredUsername: "bob",
		});

		expect(response.status).toBe(303);
		const session = await sessionOf(instance.api, response);
		const { user } = shownSession.parse(await session.json());
		expect(user.name).toBe("bob");
		expect(await instanceAuditOf(instance.api)).toMatchObject({
			entries: [
				{
					actor: { kind: "user", id: user.id },
					apiTokenId: null,
					workspace: null,
					result: "logged_in",
				},
				{
					actor: { kind: "user", id: user.id },
					apiTokenId: null,
					workspace: null,
					result: "user_created",
				},
			],
			nextCursor: null,
		});
		expect(instance.api.logEntries).toContainEqual(
			expect.objectContaining({ message: "user created", user: user.id }),
		);
	});

	test("reaches the user it created at the first login again at a later login", async () => {
		const instance = await startOidcInstance();
		const first = await userOf(
			instance.api,
			await logInThroughProvider(instance, {
				subject: SUBJECT,
				preferredUsername: "bob",
			}),
		);

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
			preferredUsername: "robert",
		});

		expect(await userOf(instance.api, response)).toEqual(first);
		expect(await usersNamed(instance.api)).toEqual(["bob"]);
	});

	test.each([
		{
			case: "the preferred user name",
			claims: { preferredUsername: "bob", email: "bob@example.org" },
			name: "bob",
		},
		{
			case: "the preferred user name without surrounding whitespace",
			claims: { preferredUsername: " bob\t" },
			name: "bob",
		},
		{
			case: "the email without a preferred user name",
			claims: { email: "bob@example.org" },
			name: "bob@example.org",
		},
		{
			case: "the email when the preferred user name is blank",
			claims: { preferredUsername: "  ", email: "bob@example.org" },
			name: "bob@example.org",
		},
		{
			case: "the email when the preferred user name is too long",
			claims: { preferredUsername: "b".repeat(201), email: "bob@example.org" },
			name: "bob@example.org",
		},
		{
			case: "the subject without a preferred user name and an email",
			claims: {},
			name: SUBJECT,
		},
		{
			case: "the subject when the email is blank",
			claims: { email: " " },
			name: SUBJECT,
		},
	])("names the new user after $case", async ({ claims, name }) => {
		const instance = await startOidcInstance();

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
			...claims,
		});

		expect((await userOf(instance.api, response)).name).toBe(name);
	});

	test("refuses an identity whose user name another user has already, without a session or a link to that user", async () => {
		const instance = await startOidcInstance();
		await instance.api.createUser("alice", PASSWORD);

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
			preferredUsername: "alice",
		});

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			code: "oidc_user_name_taken",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(cookieOf(response, LOGIN_COOKIE)?.maxAge).toBe(0);
		expect(await linkedSubjects(instance.api)).toEqual([]);
		expect(await auditedLogins(instance.api)).toEqual([
			{ result: "login_failed", actor: null, reason: "user_name_taken" },
		]);
	});

	test("refuses an identity that names no valid user name, without a session or a user", async () => {
		const instance = await startOidcInstance();

		const response = await logInThroughProvider(instance, {
			subject: "s".repeat(201),
		});

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "oidc_user_name_missing",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(await usersNamed(instance.api)).toEqual([]);
		expect(await auditedLogins(instance.api)).toEqual([
			{ result: "login_failed", actor: null, reason: "no_user_name" },
		]);
	});

	test.each([
		{ case: "the same user name", names: ["bob", "bob"] },
		{ case: "different user names", names: ["bob", "robert"] },
	])(
		"creates one user for two simultaneous first logins of the same identity with $case",
		async ({ names }) => {
			const instance = await startOidcInstance();
			const callbacks = await Promise.all(
				names.map(async (preferredUsername) => {
					const login = await startLogin(instance.api);
					const callbackUrl = await instance.provider.signIn(
						login.authorizationUrl,
						{ subject: SUBJECT, preferredUsername },
					);
					return { callbackUrl, loginCookie: login.loginCookie };
				}),
			);

			const unlockUsers = await lockUsers(instance.api);
			const answers = callbacks.map(({ callbackUrl, loginCookie }) =>
				callBack(instance.api, callbackUrl, loginCookie),
			);
			try {
				await untilSessionsWaitForALock(instance.api.database.sql, 2);
			} finally {
				await unlockUsers();
			}
			const responses = await Promise.all(answers);

			const [first, second] = await Promise.all(
				responses.map((response) => userOf(instance.api, response)),
			);
			expect(second).toEqual(first);
			expect(await usersNamed(instance.api)).toHaveLength(1);
		},
	);
});

describe("logging in through the OIDC provider as a deactivated user", () => {
	test("is refused without a session, and audits why", async () => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);
		const admin = await instance.api.issueInstanceAdminToken();
		await instance.api.post(
			"/api/operations/core.deactivateUser",
			JSON.stringify({ user: alice }),
			{ Authorization: `Bearer ${admin.token}` },
		);

		const response = await logInThroughProvider(instance, {
			subject: SUBJECT,
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "user_deactivated",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(cookieOf(response, LOGIN_COOKIE)?.maxAge).toBe(0);
		expect(await auditedLogins(instance.api)).toEqual([
			{
				result: "succeeded",
				actor: { kind: "service_account", id: admin.serviceAccountId },
			},
			{
				result: "login_failed",
				actor: { kind: "user", id: alice },
				reason: "deactivated_user",
			},
		]);
	});
});

describe("logging in with a local password as a user the OIDC login created", () => {
	test.each([
		{ case: "any password", password: PASSWORD },
		{
			case: "the password of the hash for unknown names",
			password: "workbench: no user has this name",
		},
	])("is refused like a wrong password, with $case", async ({ password }) => {
		const instance = await startOidcInstance();
		const bob = await userOf(
			instance.api,
			await logInThroughProvider(instance, {
				subject: SUBJECT,
				preferredUsername: "bob",
			}),
		);

		const response = await instance.api.post(
			"/api/session",
			JSON.stringify({ name: "bob", password }),
			{ "Content-Type": "application/json" },
		);

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			code: "invalid_credentials",
		});
		expect((await auditedLogins(instance.api)).at(-1)).toEqual({
			result: "login_failed",
			actor: { kind: "user", id: bob.id },
			reason: "wrong_password",
		});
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
			{ result: "login_failed", actor: null, reason: "invalid_oidc_response" },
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

describe("a response of the OIDC provider the instance cannot trust", () => {
	test.each<{ case: string; forgery: OidcResponseForgery }>([
		{
			case: "an ID token with a nonce of another login",
			forgery: { kind: "nonce", nonce: "other-nonce" },
		},
		{
			case: "an ID token signed by a key the provider does not publish",
			forgery: { kind: "unpublished_signing_key" },
		},
		{
			case: "an ID token naming a key ID the provider does not publish",
			forgery: { kind: "key_id", keyId: "unknown" },
		},
		{
			case: "an ID token of another issuer",
			forgery: { kind: "issuer", issuer: "https://idp.example/realms/other" },
		},
		{
			case: "an ID token for another client",
			forgery: { kind: "audience", audience: "another-client" },
		},
		{
			case: "an ID token that expired longer ago than the clock tolerance",
			forgery: {
				kind: "lifetime",
				issuedAtOffsetS: -360,
				expiresAtOffsetS: -60,
			},
		},
		{
			case: "a callback naming another issuer",
			forgery: {
				kind: "callback_issuer",
				issuer: "https://idp.example/realms/other",
			},
		},
		{
			case: "a token response that is not JSON",
			forgery: { kind: "token_response_not_json" },
		},
		{
			case: "a token response without an ID token",
			forgery: { kind: "token_response_without_id_token" },
		},
	])("is rejected with $case", async ({ forgery }) => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);

		const response = await logInWithForgedResponse(instance, forgery);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_oidc_response",
		});
		expect(cookieOf(response, SESSION_COOKIE)).toBeUndefined();
		expect(cookieOf(response, LOGIN_COOKIE)?.maxAge).toBe(0);
		expect(await auditedLogins(instance.api)).toEqual([
			{ result: "login_failed", actor: null, reason: "invalid_oidc_response" },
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

	test("ends with 502 when the provider answers the request for its discovery document with an error", async () => {
		const { api, provider } = await startOidcInstance();
		provider.failDiscovery();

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
				reason: "provider_error",
			}),
		);
	});

	test("ends with 502 when the provider refuses a code it has exchanged already", async () => {
		const instance = await startOidcInstance();
		const alice = await instance.api.createUser("alice", PASSWORD);
		await instance.api.linkOidcIdentity(alice, SUBJECT);
		const login = await startLogin(instance.api);
		const callbackUrl = await instance.provider.signIn(login.authorizationUrl, {
			subject: SUBJECT,
		});
		await callBack(instance.api, callbackUrl, login.loginCookie);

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
		expect(cookieOf(response, LOGIN_COOKIE)?.maxAge).toBe(0);
		expect(instance.provider.tokenRequests()).toBe(2);
		expect(instance.api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "oidc provider failed",
				reason: "provider_error",
			}),
		);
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
		const unreachable = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});
		isReachable = true;

		const response = await fetch(`${api.url}${START_PATH}`, {
			redirect: "manual",
		});

		expect({
			unreachable: unreachable.status,
			reached: response.status,
		}).toEqual({ unreachable: 502, reached: 303 });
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
