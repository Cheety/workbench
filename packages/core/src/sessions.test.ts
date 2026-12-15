import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { Secret } from "./config.ts";
import {
	ARGON2ID_PASSWORD_CHECKS,
	createSessions,
	createSessionsWithPasswordChecks,
} from "./sessions.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const PASSWORD = "correct horse battery staple";

const SESSION_PATH = "/api/session";

const PRODUCTION_ARGON2ID_PREFIX = "$argon2id$v=19$m=65536,t=2,p=1$";

const SESSION_COOKIE = "__Host-workbench-session";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

const loggedIn = z.object({
	user: z.object({ id: z.string(), name: z.string() }),
	csrfToken: z.string().min(32),
	expiresAt: z.iso.datetime(),
});

const problem = z.record(z.string(), z.unknown());

type Session = {
	readonly cookie: string;
	readonly csrfToken: string;
};

function logIn(api: ApiInstance, name: string, password: string) {
	return api.post(SESSION_PATH, JSON.stringify({ name, password }), {
		"Content-Type": "application/json",
	});
}

async function sessionOf(response: Response): Promise<Session> {
	const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
	const { csrfToken } = loggedIn.parse(await response.json());
	return { cookie: `${cookie.name}=${cookie.value}`, csrfToken };
}

describe("logging in with a local password", () => {
	test("lets the first instance admin call an operation as a user with the session cookie", async () => {
		const api = await startInstance();
		const admin = await api.createInstanceAdminUser("admin", PASSWORD);
		const session = await sessionOf(await logIn(api, "admin", PASSWORD));

		const response = await api.post(
			"/api/operations/core.createWorkspace",
			JSON.stringify({ name: "Shared" }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);

		expect(response.status).toBe(200);
		const audit = await api.post(
			"/api/operations/core.listInstanceAuditEntries",
			JSON.stringify({ limit: 1, cursor: null }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);
		expect(await audit.json()).toMatchObject({
			entries: [
				{
					operation: "core.createWorkspace",
					actor: { kind: "user", id: admin },
					apiTokenId: null,
					result: "succeeded",
				},
			],
		});
	});

	test("answers with the user, a CSRF token and a session cookie that is Secure, HttpOnly and SameSite", async () => {
		const api = await startInstance();
		const user = await api.createUser("alice", PASSWORD);

		const response = await logIn(api, "alice", PASSWORD);

		expect(response.status).toBe(200);
		expect(loggedIn.parse(await response.json())).toEqual({
			user: { id: user, name: "alice" },
			csrfToken: expect.any(String),
			expiresAt: "2026-11-26T20:00:00.000Z",
		});
		const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
		expect(cookie.name).toBe(SESSION_COOKIE);
		expect(cookie.secure).toBe(true);
		expect(cookie.httpOnly).toBe(true);
		expect(cookie.sameSite).toBe("strict");
		expect(cookie.path).toBe("/");
		expect(cookie.maxAge).toBe(12 * 60 * 60);
	});

	test("accepts the longest password a user can have, counted in characters", async () => {
		const api = await startInstance();
		const password = "\u{1F511}".repeat(256);
		await api.createUser("alice", password);

		const response = await logIn(api, "alice", password);

		expect(response.status).toBe(200);
	});

	test("logs in with a name surrounded by whitespace, as creating the user trims it", async () => {
		const api = await startInstance();
		const user = await api.createUser("alice", PASSWORD);

		const response = await logIn(api, " alice\t", PASSWORD);

		expect(response.status).toBe(200);
		expect(loggedIn.parse(await response.json()).user).toEqual({
			id: user,
			name: "alice",
		});
	});

	test("refuses a name with a NUL character as invalid input, since Postgres cannot store it", async () => {
		const api = await startInstance();

		const response = await logIn(api, "ali\u0000ce", PASSWORD);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_input" });
	});

	test("refuses a body that is not UTF-8 as invalid input without checking the credentials", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const latin1Body = Buffer.concat([
			Buffer.from('{"name":"alice","password":"gr'),
			Buffer.from([0xfc]),
			Buffer.from('n correct horse battery staple"}'),
		]);

		const response = await fetch(`${api.url}${SESSION_PATH}`, {
			method: "POST",
			body: latin1Body,
			headers: { "Content-Type": "application/json" },
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_input" });
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(await instanceAudit(api)).toEqual({
			entries: [],
			nextCursor: null,
		});
		expect(
			await api.database.sql`SELECT * FROM core.login_throttles`,
		).toHaveLength(0);
		expect(api.logEntries).not.toContainEqual(
			expect.objectContaining({ message: "login failed" }),
		);
	});

	test("answers a wrong password and an unknown name alike, without a session cookie", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);

		const responses = await Promise.all([
			logIn(api, "alice", `not ${PASSWORD}`),
			logIn(api, "mallory", PASSWORD),
		]);

		const answers = await Promise.all(
			responses.map(async (response) => ({
				status: response.status,
				cookie: response.headers.get("Set-Cookie"),
				body: {
					...problem.parse(await response.json()),
					correlationId: null,
				},
			})),
		);
		expect(answers[0]).toEqual({
			status: 401,
			cookie: null,
			body: expect.objectContaining({ code: "invalid_credentials" }),
		});
		expect(answers[1]).toEqual(answers[0]);
	});

	test.each([
		{ case: "no content type", headers: {} },
		{ case: "a form", headers: { "Content-Type": "text/plain" } },
	])(
		"refuses a login with $case, as a cross-site form would send it",
		async ({ headers }) => {
			const api = await startInstance();
			await api.createUser("alice", PASSWORD);

			const response = await api.post(
				SESSION_PATH,
				JSON.stringify({ name: "alice", password: PASSWORD }),
				headers,
			);

			expect(response.status).toBe(415);
			expect(response.headers.get("Set-Cookie")).toBeNull();
		},
	);
});

describe("a request with a session cookie", () => {
	test.each([
		{ case: "without a CSRF token", headers: {} },
		{ case: "with a wrong CSRF token", headers: { "X-CSRF-Token": "forged" } },
	])("is refused $case", async ({ headers }) => {
		const api = await startInstance();
		await api.createInstanceAdminUser("admin", PASSWORD);
		const session = await sessionOf(await logIn(api, "admin", PASSWORD));

		const response = await api.post(
			"/api/operations/core.createWorkspace",
			JSON.stringify({ name: "Shared" }),
			{ Cookie: session.cookie, ...headers },
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "invalid_csrf_token",
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "request refused",
				reason: "invalid_csrf_token",
			}),
		);
		expect(
			await api.database.sql`SELECT FROM core.workspaces WHERE name = 'Shared'`,
		).toHaveLength(0);
	});

	test("lists the operations without a CSRF token, since reading them changes nothing", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));

		const response = await fetch(`${api.url}/api/operations`, {
			headers: { Cookie: session.cookie },
		});

		expect(response.status).toBe(200);
	});

	test("is refused once the session has expired", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));
		api.setClock(new Date("2026-11-26T20:00:00.000Z"));

		const response = await api.post(
			"/api/operations/core.listWorkspaces",
			JSON.stringify({ limit: 10, cursor: null }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);

		expect(response.status).toBe(401);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "request not authenticated",
				reason: "expired_session",
			}),
		);
	});

	test("acts as the actor of the API token when it also carries a bearer token", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));
		const token = await api.issueToken("owner");

		const response = await api.post(
			"/api/operations/core.listWorkspaces",
			JSON.stringify({ limit: 10, cursor: null }),
			{ Cookie: session.cookie, Authorization: `Bearer ${token}` },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			workspaces: [{ role: "owner" }],
		});
	});
});

async function instanceAudit(api: ApiInstance): Promise<unknown> {
	const admin = await api.issueInstanceAdminToken();
	const response = await api.post(
		"/api/operations/core.listInstanceAuditEntries",
		JSON.stringify({ limit: 10, cursor: null }),
		{ Authorization: `Bearer ${admin.token}` },
	);
	return response.json();
}

describe("the audit of logins", () => {
	test("names each login and each failed login, the newest first", async () => {
		const api = await startInstance();
		const alice = await api.createUser("alice", PASSWORD);
		await logIn(api, "alice", `not ${PASSWORD}`);
		await logIn(api, "alice", PASSWORD);
		await logIn(api, "mallory", PASSWORD);

		const audit = await instanceAudit(api);

		expect(audit).toEqual({
			entries: [
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: null,
					apiTokenId: null,
					workspace: null,
					result: "login_failed",
					reason: "unknown_user",
				},
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: { kind: "user", id: alice },
					apiTokenId: null,
					workspace: null,
					result: "logged_in",
				},
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: { kind: "user", id: alice },
					apiTokenId: null,
					workspace: null,
					result: "login_failed",
					reason: "wrong_password",
				},
			],
			nextCursor: null,
		});
	});

	test("logs each login and failed login with its reason, but never the password", async () => {
		const api = await startInstance();
		const alice = await api.createUser("alice", PASSWORD);

		await logIn(api, "alice", `not ${PASSWORD}`);
		await logIn(api, "alice", PASSWORD);

		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "login failed",
				reason: "wrong_password",
				user: alice,
			}),
		);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "user logged in",
				user: alice,
			}),
		);
		expect(JSON.stringify(api.logEntries)).not.toContain(PASSWORD);
	});

	test("records failed logins of one actor for the same reason once a minute, so guessing does not grow the audit", async () => {
		const api = await startInstance();
		await logIn(api, "mallory", PASSWORD);
		await logIn(api, "trudy", PASSWORD);
		api.setClock(new Date("2026-11-26T08:00:59.999Z"));
		await logIn(api, "mallory", `not ${PASSWORD}`);
		api.setClock(new Date("2026-11-26T08:01:00.000Z"));
		await logIn(api, "mallory", PASSWORD);

		const audit = await instanceAudit(api);

		expect(audit).toMatchObject({
			entries: [
				{ occurredAt: "2026-11-26T08:01:00.000Z", reason: "unknown_user" },
				{ occurredAt: "2026-11-26T08:00:00.000Z", reason: "unknown_user" },
			],
		});
	});
});

async function failLogins(
	api: ApiInstance,
	name: string,
	times: number,
): Promise<number[]> {
	const statuses: number[] = [];
	for (let attempt = 0; attempt < times; attempt += 1)
		statuses.push((await logIn(api, name, `not ${PASSWORD}`)).status);
	return statuses;
}

describe("the rate limit of logins", () => {
	test("answers the attempt after five failed logins of a name with 429 and Retry-After, even with the right password", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const failed = await failLogins(api, "alice", 5);
		api.setClock(new Date("2026-11-26T08:05:00.000Z"));

		const response = await logIn(api, "alice", PASSWORD);

		expect(failed).toEqual([401, 401, 401, 401, 401]);
		expect(response.status).toBe(429);
		expect(response.headers.get("Retry-After")).toBe("600");
		expect(response.headers.get("Set-Cookie")).toBeNull();
		expect(await response.json()).toMatchObject({ code: "login_throttled" });
	});

	test("throttles an unknown name like a known one", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		await failLogins(api, "alice", 5);
		await failLogins(api, "mallory", 5);

		const responses = await Promise.all([
			logIn(api, "alice", PASSWORD),
			logIn(api, "mallory", PASSWORD),
		]);

		expect(
			responses.map((response) => [
				response.status,
				response.headers.get("Retry-After"),
			]),
		).toEqual([
			[429, "900"],
			[429, "900"],
		]);
	});

	test("lets the name log in again once fifteen minutes have passed since the first failed login", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		await failLogins(api, "alice", 6);
		api.setClock(new Date("2026-11-26T08:15:00.000Z"));

		const response = await logIn(api, "alice", PASSWORD);

		expect(response.status).toBe(200);
	});

	test("forgets the failed logins of a name once it logs in", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		await failLogins(api, "alice", 4);
		await logIn(api, "alice", PASSWORD);

		const failed = await failLogins(api, "alice", 5);

		expect(failed).toEqual([401, 401, 401, 401, 401]);
	});

	test("keeps no attempted name in plain text, since it is often a mistyped password", async () => {
		const api = await startInstance();
		await logIn(api, " my secret password\t", PASSWORD);

		const throttles = await api.database
			.sql`SELECT * FROM core.login_throttles`;

		expect(throttles).toHaveLength(1);
		expect(JSON.stringify(throttles)).not.toContain("my secret password");
	});

	test("lets no more than five of many simultaneous attempts check the password", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);

		const responses = await Promise.all(
			Array.from({ length: 12 }, () => logIn(api, "alice", `not ${PASSWORD}`)),
		);

		const statuses = responses.map((response) => response.status).toSorted();
		expect(statuses).toEqual([...Array(5).fill(401), ...Array(7).fill(429)]);
	});

	test("audits a throttled attempt as a failed login", async () => {
		const api = await startInstance();
		const alice = await api.createUser("alice", PASSWORD);
		await failLogins(api, "alice", 5);
		api.setClock(new Date("2026-11-26T08:01:00.000Z"));
		await logIn(api, "alice", PASSWORD);

		const audit = await instanceAudit(api);

		expect(audit).toMatchObject({
			entries: [
				{
					actor: { kind: "user", id: alice },
					result: "login_failed",
					reason: "throttled",
				},
				{
					actor: { kind: "user", id: alice },
					result: "login_failed",
					reason: "wrong_password",
				},
			],
		});
	});
});

describe("the session of a logged-in user", () => {
	test("names its user, CSRF token and expiry, so a reloaded client can continue", async () => {
		const api = await startInstance();
		const alice = await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));

		const response = await fetch(`${api.url}${SESSION_PATH}`, {
			headers: { Cookie: session.cookie },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			user: { id: alice, name: "alice" },
			isInstanceAdmin: false,
			csrfToken: session.csrfToken,
			expiresAt: "2026-11-26T20:00:00.000Z",
		});
	});

	test("tells an instance admin so, so the shell can offer the plugin administration", async () => {
		const api = await startInstance();
		await api.createInstanceAdminUser("admin", PASSWORD);
		const session = await sessionOf(await logIn(api, "admin", PASSWORD));

		const response = await fetch(`${api.url}${SESSION_PATH}`, {
			headers: { Cookie: session.cookie },
		});

		expect(await response.json()).toMatchObject({ isInstanceAdmin: true });
	});

	test("tells an instance admin so on logging in", async () => {
		const api = await startInstance();
		await api.createInstanceAdminUser("admin", PASSWORD);

		const response = await logIn(api, "admin", PASSWORD);

		expect(await response.json()).toMatchObject({ isInstanceAdmin: true });
	});

	test("ends with logging out, after which its cookie no longer authenticates", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));

		const loggedOut = await fetch(`${api.url}${SESSION_PATH}`, {
			method: "DELETE",
			headers: { Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		});

		expect(loggedOut.status).toBe(204);
		const cleared = Bun.Cookie.parse(loggedOut.headers.get("Set-Cookie") ?? "");
		expect([cleared.name, cleared.value, cleared.maxAge]).toEqual([
			SESSION_COOKIE,
			"",
			0,
		]);
		const afterwards = await fetch(`${api.url}${SESSION_PATH}`, {
			headers: { Cookie: session.cookie },
		});
		expect(afterwards.status).toBe(401);
	});

	test("does not end on a logout without its CSRF token", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await sessionOf(await logIn(api, "alice", PASSWORD));

		const loggedOut = await fetch(`${api.url}${SESSION_PATH}`, {
			method: "DELETE",
			headers: { Cookie: session.cookie },
		});

		expect(loggedOut.status).toBe(403);
		const afterwards = await fetch(`${api.url}${SESSION_PATH}`, {
			headers: { Cookie: session.cookie },
		});
		expect(afterwards.status).toBe(200);
	});
});

const createdInvitation = z.object({ token: z.string() });

async function createInvitation(
	api: ApiInstance,
	adminToken: string,
): Promise<z.infer<typeof createdInvitation>> {
	const response = await api.post(
		"/api/operations/core.createInvitation",
		JSON.stringify({
			workspace: API_INSTANCE_WORKSPACE,
			role: "editor",
			validDays: 7,
		}),
		{ Authorization: `Bearer ${adminToken}` },
	);
	return createdInvitation.parse(await response.json());
}

const storedPasswordHash = z.object({ password_hash: z.string() });

describe("the password checks of logins", () => {
	test("refuses a login without checking its password while one check runs and another waits", async () => {
		const api = await startInstance();
		const held = Promise.withResolvers<boolean>();
		let checks = 0;
		const sessions = await createSessionsWithPasswordChecks(
			{
				sql: api.database.sql,
				now: () => new Date("2026-11-26T08:00:00.000Z"),
				newId: () => crypto.randomUUID(),
				newSessionToken: () => new Secret("wbs_password-checks"),
			},
			{
				verify: () => {
					checks += 1;
					return held.promise;
				},
				hash: (password) => Bun.password.hash(password),
				hashOfNoUser: () => Bun.password.hash("no user has this name"),
				limits: { running: 1, waiting: 1 },
			},
		);
		const { logger, entries } = recordingLogger();
		const logins = ["mallory", "trudy", "eve"].map((name) =>
			sessions.logIn({ name, password: new Secret(PASSWORD) }, logger),
		);

		const refused = await Promise.race(logins);

		expect({ refused, checks }).toEqual({
			refused: {
				loggedIn: false,
				reason: "too_many_password_checks",
				retryAfterMs: 1000,
			},
			checks: 1,
		});
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "login failed",
				reason: "too_many_password_checks",
			}),
		);
		held.resolve(false);
		expect(await Promise.all(logins)).toEqual(
			expect.arrayContaining([
				{ loggedIn: false, reason: "invalid_credentials" },
				{ loggedIn: false, reason: "invalid_credentials" },
			]),
		);
		expect(checks).toBe(2);
	});

	test("check a login under an unknown name against the hash of no user from the given password checks", async () => {
		const api = await startInstance();
		const checkedHashes: string[] = [];
		const sessions = await createSessionsWithPasswordChecks(
			{
				sql: api.database.sql,
				now: () => new Date("2026-11-26T08:00:00.000Z"),
				newId: () => crypto.randomUUID(),
				newSessionToken: () => new Secret("wbs_password-checks"),
			},
			{
				verify: (_password, hash) => {
					checkedHashes.push(hash);
					return Promise.resolve(false);
				},
				hash: (password) => Bun.password.hash(password),
				hashOfNoUser: () => Promise.resolve("$argon2id$of-no-user"),
				limits: { running: 1, waiting: 1 },
			},
		);

		const login = await sessions.logIn(
			{ name: "mallory", password: new Secret(PASSWORD) },
			recordingLogger().logger,
		);

		expect(login).toEqual({ loggedIn: false, reason: "invalid_credentials" });
		expect(checkedHashes).toEqual(["$argon2id$of-no-user"]);
	});

	test("check a login under an unknown name at the Argon2id cost of a known one", async () => {
		const hashOfNoUser = await ARGON2ID_PASSWORD_CHECKS.hashOfNoUser();

		expect(hashOfNoUser).toStartWith(PRODUCTION_ARGON2ID_PREFIX);
	});

	test("stores the password of a redeemed invitation at the Argon2id cost of production", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token);
		const sessions = await createSessions({
			sql: api.database.sql,
			now: () => new Date("2026-11-26T08:00:00.000Z"),
			newId: () => crypto.randomUUID(),
			newSessionToken: () => new Secret("wbs_redeemed-invitation"),
		});

		const redeemed = await sessions.redeemInvitation(
			{
				token: new Secret(invitation.token),
				name: "carol",
				password: new Secret(PASSWORD),
			},
			recordingLogger().logger,
		);

		expect(redeemed).toMatchObject({ loggedIn: true });
		const stored = storedPasswordHash.array().parse(
			await api.database.sql`
				SELECT password_hash FROM core.users WHERE name = ${"carol"}`,
		);
		expect(stored).toHaveLength(1);
		expect(stored[0]?.password_hash).toStartWith(PRODUCTION_ARGON2ID_PREFIX);
	});
});
