import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { answerInvitationRequest } from "./invitation-api.ts";
import {
	createSessionsWithPasswordChecks,
	type PasswordChecks,
	type Sessions,
} from "./sessions.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { hashPassword, InvalidPasswordError } from "./users.ts";

const PASSWORD = "correct horse battery staple";

const INVITATION_PATH = "/api/session/invitation";

const SESSION_COOKIE = "__Host-workbench-session";

const instances: ApiInstance[] = [];

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	const started = instances.splice(0);
	for (const instance of started) await instance.stop();
	expect(
		started.flatMap((instance) =>
			instance.logEntries.filter(
				({ message }) => message === "operation answered an undeclared error",
			),
		),
	).toEqual([]);
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

const createdInvitation = z.object({
	id: z.string(),
	token: z.string(),
});

type CreatedInvitation = z.infer<typeof createdInvitation>;

async function createInvitation(
	api: ApiInstance,
	adminToken: string,
	role: string,
): Promise<CreatedInvitation> {
	const response = await api.post(
		"/api/operations/core.createInvitation",
		JSON.stringify({ workspace: API_INSTANCE_WORKSPACE, role, validDays: 7 }),
		{ Authorization: `Bearer ${adminToken}` },
	);
	return createdInvitation.parse(await response.json());
}

function redeem(
	api: ApiInstance,
	token: string,
	name: string,
): Promise<Response> {
	return api.post(
		INVITATION_PATH,
		JSON.stringify({ token, name, password: PASSWORD }),
		{ "Content-Type": "application/json" },
	);
}

const openedSession = z.object({
	user: z.object({ id: z.string(), name: z.string() }),
	csrfToken: z.string(),
});

async function workspacesOfSession(
	api: ApiInstance,
	response: Response,
): Promise<unknown> {
	const cookie = response.headers
		.getSetCookie()
		.map((header) => Bun.Cookie.parse(header))
		.find((found) => found.name === SESSION_COOKIE);
	const { csrfToken } = openedSession.parse(await response.json());
	const listed = await api.post(
		"/api/operations/core.listWorkspaces",
		JSON.stringify({ limit: 10, cursor: null }),
		{
			Cookie: `${SESSION_COOKIE}=${cookie?.value ?? ""}`,
			"X-CSRF-Token": csrfToken,
		},
	);
	return listed.json();
}

describe("redeeming an invitation", () => {
	test("creates a user with the membership of the invitation and opens its session", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(200);
		expect(await workspacesOfSession(api, response)).toEqual({
			workspaces: [
				{ id: API_INSTANCE_WORKSPACE, name: "Accounts", role: "editor" },
			],
			nextCursor: null,
		});
	});
});

async function userNames(api: ApiInstance): Promise<readonly string[]> {
	const rows: { name: string }[] = await api.database
		.sql`SELECT name FROM core.users ORDER BY name`;
	return rows.map((row) => row.name);
}

const listedAuditEntries = z.object({
	entries: z.array(
		z.object({
			actor: z.unknown(),
			result: z.string(),
			reason: z.string().optional(),
		}),
	),
});

async function auditedLoginFailures(
	api: ApiInstance,
	adminToken: string,
): Promise<unknown> {
	const response = await callAsInstanceOperation(
		api,
		adminToken,
		"core.listInstanceAuditEntries",
		{ limit: 100, cursor: null },
	);
	const { entries } = listedAuditEntries.parse(await response.json());
	return entries
		.filter((entry) => entry.result === "login_failed")
		.map(({ actor, reason }) => ({ actor, reason }));
}

describe("the name of a redeemed invitation", () => {
	test("keeps characters of several UTF-8 bytes unchanged", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");

		const response = await redeem(api, invitation.token, "Jürgen 🦊");

		expect(response.status).toBe(200);
		expect(await userNames(api)).toEqual(["Jürgen 🦊"]);
	});
});

describe("redeeming an invitation that cannot be redeemed", () => {
	test("rejects a body that is not UTF-8 as invalid input and leaves the invitation redeemable", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		const latin1Body = Buffer.concat([
			Buffer.from(`{"token":"${invitation.token}","name":"M`),
			Buffer.from([0xfc]),
			Buffer.from(`ller","password":"${PASSWORD}"}`),
		]);

		const response = await fetch(`${api.url}${INVITATION_PATH}`, {
			method: "POST",
			body: latin1Body,
			headers: { "Content-Type": "application/json" },
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_input" });
		expect(response.headers.has("Set-Cookie")).toBe(false);
		expect(await userNames(api)).toEqual([]);
		expect((await redeem(api, invitation.token, "carol")).status).toBe(200);
	});

	test("rejects an invitation redeemed already and creates no second user", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		await redeem(api, invitation.token, "carol");

		const response = await redeem(api, invitation.token, "dave");

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			code: "invalid_invitation",
		});
		expect(response.headers.has("Set-Cookie")).toBe(false);
		expect(await userNames(api)).toEqual(["carol"]);
		expect(await auditedLoginFailures(api, admin.token)).toEqual([
			{ actor: null, reason: "invalid_invitation" },
		]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "login failed",
				reason: "invitation_redeemed",
			}),
		);
	});

	test("accepts an invitation redeemed one millisecond before its validity ends", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		api.setClock(new Date("2026-12-03T07:59:59.999Z"));

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(200);
		expect(await userNames(api)).toEqual(["carol"]);
	});

	test("rejects an invitation whose validity has elapsed", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		api.setClock(new Date("2026-12-03T08:00:00.000Z"));

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			code: "invalid_invitation",
		});
		expect(await userNames(api)).toEqual([]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({ reason: "invitation_expired" }),
		);
	});

	test("rejects an invitation the instance admin revoked", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		await api.post(
			"/api/operations/core.revokeInvitation",
			JSON.stringify({ id: invitation.id }),
			{ Authorization: `Bearer ${admin.token}` },
		);

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(401);
		expect(await userNames(api)).toEqual([]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({ reason: "invitation_revoked" }),
		);
	});

	test("rejects an invitation into a workspace in the trash", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		await api.post(
			"/api/operations/core.deleteWorkspace",
			JSON.stringify({ workspace: API_INSTANCE_WORKSPACE }),
			{ Authorization: `Bearer ${admin.token}` },
		);

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			code: "invalid_invitation",
		});
		expect(await userNames(api)).toEqual([]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "login failed",
				reason: "workspace_not_found",
			}),
		);
	});

	test("rejects a token that names no invitation", async () => {
		const api = await startInstance();

		const response = await redeem(api, "wbi_never-issued", "carol");

		expect(response.status).toBe(401);
		expect(await userNames(api)).toEqual([]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({ reason: "unknown_invitation" }),
		);
	});

	test("refuses a name another user has and leaves the invitation redeemable", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		await api.createUser("carol", PASSWORD);
		const invitation = await createInvitation(api, admin.token, "viewer");

		const taken = await redeem(api, invitation.token, "carol");
		const retried = await redeem(api, invitation.token, "caroline");

		expect(taken.status).toBe(409);
		expect(await taken.json()).toMatchObject({ code: "user_name_taken" });
		expect(retried.status).toBe(200);
		expect(await userNames(api)).toEqual(["carol", "caroline"]);
	});

	test("rejects a password shorter than 15 characters as invalid input", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "viewer");

		const response = await api.post(
			INVITATION_PATH,
			JSON.stringify({
				token: invitation.token,
				name: "carol",
				password: "too short",
			}),
			{ "Content-Type": "application/json" },
		);

		expect(response.status).toBe(400);
		expect(await userNames(api)).toEqual([]);
	});
});

const PASSWORD_HASH = await hashPassword(PASSWORD);

const INSTANT_PASSWORD_CHECKS: PasswordChecks = {
	verify: async () => false,
	hash: async () => PASSWORD_HASH,
	hashOfNoUser: async () => PASSWORD_HASH,
	limits: { running: 4, waiting: 64 },
};

async function sessionsOnTwoConnections(
	api: ApiInstance,
	passwordChecks: PasswordChecks,
): Promise<Sessions> {
	const pool = new SQL(api.database.url, { max: 2 });
	cleanups.push(() => pool.close());
	let issuedSessions = 0;
	return createSessionsWithPasswordChecks(
		{
			sql: pool,
			now: () => new Date("2026-11-26T09:00:00.000Z"),
			newId: () => crypto.randomUUID(),
			newSessionToken: () => {
				issuedSessions += 1;
				return new Secret(`wbs_concurrent-session-${issuedSessions}`);
			},
		},
		passwordChecks,
	);
}

function redeemThrough(
	sessions: Sessions,
	token: string,
	name: string,
): ReturnType<Sessions["redeemInvitation"]> {
	return sessions.redeemInvitation(
		{ token: new Secret(token), name, password: new Secret(PASSWORD) },
		recordingLogger().logger,
	);
}

describe("the password hashing of redemptions", () => {
	test("refuses a redemption without hashing its password while one password check runs and another waits", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		const held = Promise.withResolvers<string>();
		let hashes = 0;
		const sessions = await sessionsOnTwoConnections(api, {
			...INSTANT_PASSWORD_CHECKS,
			hash: () => {
				hashes += 1;
				return held.promise;
			},
			limits: { running: 1, waiting: 1 },
		});
		const redemptions = ["carol", "dave", "erin"].map((name) =>
			redeemThrough(sessions, invitation.token, name),
		);

		const refused = await Promise.race(redemptions);

		expect({ refused, hashes }).toEqual({
			refused: {
				loggedIn: false,
				reason: "too_many_password_checks",
				retryAfterMs: 1000,
			},
			hashes: 1,
		});
		held.resolve(PASSWORD_HASH);
		const settled = await Promise.all(redemptions);
		expect(settled.map((result) => result.loggedIn).toSorted()).toEqual([
			false,
			false,
			true,
		]);
		expect(hashes).toBe(2);
	});

	test("answers a redemption refused for too many password checks with 503, its code and Retry-After", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		const held = Promise.withResolvers<string>();
		const sessions = await sessionsOnTwoConnections(api, {
			...INSTANT_PASSWORD_CHECKS,
			hash: () => held.promise,
			limits: { running: 1, waiting: 1 },
		});
		const answers = ["carol", "dave", "erin"].map((name) =>
			answerInvitationRequest(
				{ sessions, isInstanceAdmin: () => false },
				{
					request: new Request(`https://workbench.example${INVITATION_PATH}`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							token: invitation.token,
							name,
							password: PASSWORD,
						}),
					}),
					correlationId: `request-${name}`,
					logger: recordingLogger().logger,
				},
			),
		);

		const refused = await Promise.race(answers);

		held.resolve(PASSWORD_HASH);
		await Promise.all(answers);
		expect({
			status: refused.status,
			retryAfter: refused.headers.get("Retry-After"),
			body: await refused.json(),
		}).toMatchObject({
			status: 503,
			retryAfter: "1",
			body: { code: "too_many_password_checks" },
		});
	});
});

async function lockInvitations(api: ApiInstance): Promise<() => Promise<void>> {
	const blocker = new SQL(api.database.url, { max: 1 });
	cleanups.push(() => blocker.close());
	const connection = await blocker.reserve();
	await connection`BEGIN`;
	await connection`SELECT id FROM core.invitations FOR UPDATE`;
	return async () => {
		await connection`COMMIT`;
		connection.release();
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

describe("repeated redemptions of one invitation", () => {
	test("name the rest of the window in Retry-After, rounded up to whole seconds", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		await api.createUser("carol", PASSWORD);
		const invitation = await createInvitation(api, admin.token, "viewer");
		for (const _ of [1, 2, 3, 4, 5])
			await redeem(api, invitation.token, "carol");
		api.setClock(new Date("2026-11-26T08:05:00.600Z"));

		const throttled = await redeem(api, invitation.token, "caroline");

		expect(throttled.status).toBe(429);
		expect(throttled.headers.get("Retry-After")).toBe("600");
	});

	test("refuse a sixth attempt within 15 minutes without creating a user, and allow one after the window", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		await api.createUser("carol", PASSWORD);
		const invitation = await createInvitation(api, admin.token, "viewer");
		for (const _ of [1, 2, 3, 4, 5])
			await redeem(api, invitation.token, "carol");

		const throttled = await redeem(api, invitation.token, "caroline");

		expect(throttled.status).toBe(429);
		expect(throttled.headers.get("Retry-After")).toBe("900");
		expect(await throttled.json()).toMatchObject({
			code: "redemption_throttled",
		});
		expect(await userNames(api)).toEqual(["carol"]);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "login failed",
				reason: "redemption_throttled",
			}),
		);
		expect(await auditedLoginFailures(api, admin.token)).toContainEqual({
			actor: null,
			reason: "throttled",
		});
		api.setClock(new Date("2026-11-26T08:15:00.000Z"));
		const afterwards = await redeem(api, invitation.token, "caroline");
		expect(afterwards.status).toBe(200);
	});

	test("do not count an attempt whose password breaks the rule", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "viewer");
		const sessions = await sessionsOnTwoConnections(
			api,
			INSTANT_PASSWORD_CHECKS,
		);
		for (const _ of [1, 2, 3, 4, 5])
			await expect(
				sessions.redeemInvitation(
					{
						token: new Secret(invitation.token),
						name: "carol",
						password: new Secret("too short"),
					},
					recordingLogger().logger,
				),
			).rejects.toBeInstanceOf(InvalidPasswordError);

		const redeemed = await redeemThrough(sessions, invitation.token, "carol");

		expect(redeemed).toMatchObject({ loggedIn: true });
	});
});

type HeldHashes = {
	readonly checks: PasswordChecks;
	readonly allStarted: Promise<void>;
	readonly release: () => void;
};

function hashesHeldTogether(count: number): HeldHashes {
	const allStarted = Promise.withResolvers<void>();
	const released = Promise.withResolvers<string>();
	let started = 0;
	return {
		checks: {
			...INSTANT_PASSWORD_CHECKS,
			hash: () => {
				started += 1;
				if (started === count) allStarted.resolve();
				return released.promise;
			},
		},
		allStarted: allStarted.promise,
		release: () => released.resolve(PASSWORD_HASH),
	};
}

describe("simultaneous redemptions of one invitation", () => {
	test.each([
		{ case: "the same user name", names: ["carol", "carol"] },
		{ case: "different user names", names: ["carol", "dave"] },
	])("create at most one user with $case", async ({ names }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		const hashes = hashesHeldTogether(names.length);
		const sessions = await sessionsOnTwoConnections(api, hashes.checks);
		const { logger } = recordingLogger();
		const redemptions = names.map((name) =>
			sessions.redeemInvitation(
				{
					token: new Secret(invitation.token),
					name,
					password: new Secret(PASSWORD),
				},
				logger,
			),
		);
		await hashes.allStarted;
		const unlockInvitations = await lockInvitations(api);
		hashes.release();
		await untilSessionsWaitForALock(api.database.sql, names.length);

		await unlockInvitations();

		const results = await Promise.all(redemptions);
		expect(results.map((result) => result.loggedIn).toSorted()).toEqual([
			false,
			true,
		]);
		expect(await userNames(api)).toHaveLength(1);
		expect(
			await api.database
				.sql`SELECT role FROM core.memberships WHERE actor_kind = 'user'`,
		).toEqual([{ role: "editor" }]);
	});
});

function callAsInstanceOperation(
	api: ApiInstance,
	token: string,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(`/api/operations/${operation}`, JSON.stringify(input), {
		Authorization: `Bearer ${token}`,
	});
}

describe("creating an invitation", () => {
	test("answers with a one-time token, the membership and the end of its validity", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.createInvitation",
			{ workspace: API_INSTANCE_WORKSPACE, role: "viewer", validDays: 7 },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: expect.any(String),
			token: "wbi_created-invitation-1",
			workspace: API_INSTANCE_WORKSPACE,
			role: "viewer",
			expiresAt: "2026-12-03T08:00:00.000Z",
		});
	});

	test("redeems the token without keeping it in any column", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "viewer");

		const response = await redeem(api, invitation.token, "carol");

		expect(response.status).toBe(200);
		const rows: { stored: string }[] = await api.database
			.sql`SELECT to_jsonb(invitations)::text AS stored FROM core.invitations`;
		expect(rows.map(({ stored }) => stored.includes(invitation.token))).toEqual(
			[false],
		);
	});

	test.each([
		{
			operation: "core.createInvitation",
			input: {
				workspace: API_INSTANCE_WORKSPACE,
				role: "viewer",
				validDays: 7,
			},
		},
		{
			operation: "core.revokeInvitation",
			input: { id: "00000000-0000-4000-8000-000000000001" },
		},
		{
			operation: "core.listInvitations",
			input: { limit: 10, cursor: null },
		},
	])(
		"denies $operation to an owner of the workspace who is no instance admin",
		async ({ operation, input }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			const owner = await api.issueIdentifiedToken("owner");

			const response = await callAsInstanceOperation(
				api,
				owner.token,
				operation,
				input,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: "not_instance_admin",
			});
			expect(
				await api.database
					.sql`SELECT count(*)::int AS count FROM core.invitations`,
			).toEqual([{ count: 0 }]);
			const audited = await callAsInstanceOperation(
				api,
				admin.token,
				"core.listInstanceAuditEntries",
				{ limit: 10, cursor: null },
			);
			expect(await audited.json()).toMatchObject({
				entries: [
					{
						actor: { kind: "service_account", id: owner.serviceAccountId },
						operation,
						result: "denied",
						reason: "not_instance_admin",
					},
				],
			});
		},
	);

	test.each([
		{
			case: "a workspace that does not exist",
			input: {
				workspace: "00000000-0000-4000-8000-00000000ffff",
				role: "viewer",
				validDays: 7,
			},
			status: 404,
			code: "core.workspace_not_found",
		},
		{
			case: "a role that does not exist",
			input: {
				workspace: API_INSTANCE_WORKSPACE,
				role: "auditor",
				validDays: 7,
			},
			status: 404,
			code: "core.unknown_role",
		},
		{
			case: "a validity longer than 30 days",
			input: {
				workspace: API_INSTANCE_WORKSPACE,
				role: "viewer",
				validDays: 31,
			},
			status: 400,
			code: "invalid_input",
		},
	])("refuses $case", async ({ input, status, code }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.createInvitation",
			input,
		);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ code });
	});
});

describe("revoking an invitation", () => {
	test("refuses an invitation redeemed already", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		await redeem(api, invitation.token, "carol");

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.revokeInvitation",
			{ id: invitation.id },
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.invitation_redeemed",
		});
	});

	test("refuses an invitation that does not exist", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.revokeInvitation",
			{ id: "00000000-0000-4000-8000-00000000ffff" },
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "core.invitation_not_found",
		});
	});

	test("names the time of the first revocation when revoked twice", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		await callAsInstanceOperation(api, admin.token, "core.revokeInvitation", {
			id: invitation.id,
		});
		api.setClock(new Date("2026-11-27T08:00:00.000Z"));

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.revokeInvitation",
			{ id: invitation.id },
		);

		expect(await response.json()).toEqual({
			id: invitation.id,
			workspace: API_INSTANCE_WORKSPACE,
			role: "editor",
			revokedAt: "2026-11-26T08:00:00.000Z",
		});
	});
});

const listedInvitations = z.object({
	invitations: z.array(z.object({ id: z.string() })),
	nextCursor: z.string().nullable(),
});

type ListedInvitations = z.infer<typeof listedInvitations>;

async function listInvitations(
	api: ApiInstance,
	adminToken: string,
	cursor: string | null,
): Promise<ListedInvitations> {
	const response = await callAsInstanceOperation(
		api,
		adminToken,
		"core.listInvitations",
		{ limit: 1, cursor },
	);
	return listedInvitations.parse(await response.json());
}

describe("listing invitations", () => {
	test("names each invitation with its membership, validity and end, the newest first, and never its token", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const redeemed = await createInvitation(api, admin.token, "editor");
		await redeem(api, redeemed.token, "carol");
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));
		const revoked = await createInvitation(api, admin.token, "viewer");
		await callAsInstanceOperation(api, admin.token, "core.revokeInvitation", {
			id: revoked.id,
		});
		api.setClock(new Date("2026-11-26T10:00:00.000Z"));
		const open = await createInvitation(api, admin.token, "owner");

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.listInvitations",
			{ limit: 10, cursor: null },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			invitations: [
				{
					id: open.id,
					workspace: API_INSTANCE_WORKSPACE,
					role: "owner",
					createdAt: "2026-11-26T10:00:00.000Z",
					expiresAt: "2026-12-03T10:00:00.000Z",
					redeemedAt: null,
					revokedAt: null,
				},
				{
					id: revoked.id,
					workspace: API_INSTANCE_WORKSPACE,
					role: "viewer",
					createdAt: "2026-11-26T09:00:00.000Z",
					expiresAt: "2026-12-03T09:00:00.000Z",
					redeemedAt: null,
					revokedAt: "2026-11-26T09:00:00.000Z",
				},
				{
					id: redeemed.id,
					workspace: API_INSTANCE_WORKSPACE,
					role: "editor",
					createdAt: "2026-11-26T08:00:00.000Z",
					expiresAt: "2026-12-03T08:00:00.000Z",
					redeemedAt: "2026-11-26T08:00:00.000Z",
					revokedAt: null,
				},
			],
			nextCursor: null,
		});
	});

	test("continues after the cursor of the page before through invitations created at the same time, so that none is repeated or skipped", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const created = [
			await createInvitation(api, admin.token, "viewer"),
			await createInvitation(api, admin.token, "viewer"),
			await createInvitation(api, admin.token, "viewer"),
		];
		const first = await listInvitations(api, admin.token, null);
		const second = await listInvitations(api, admin.token, first.nextCursor);

		const third = await listInvitations(api, admin.token, second.nextCursor);

		expect(
			[first, second, third].flatMap((page) =>
				page.invitations.map((listed) => listed.id),
			),
		).toEqual(created.map((invitation) => invitation.id).toReversed());
		expect(third.nextCursor).toBeNull();
	});

	test("refuses a cursor it did not give out", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.listInvitations",
			{ limit: 10, cursor: "not a cursor" },
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.invalid_cursor",
		});
	});
});

describe("the instance audit of invitations", () => {
	test("names the creation of the invitation with its membership, then the created user and its login", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const invitation = await createInvitation(api, admin.token, "editor");
		const redeemed = await redeem(api, invitation.token, "carol");
		const { user } = openedSession.parse(await redeemed.json());

		const response = await callAsInstanceOperation(
			api,
			admin.token,
			"core.listInstanceAuditEntries",
			{ limit: 10, cursor: null },
		);

		expect(await response.json()).toMatchObject({
			entries: [
				{ actor: { kind: "user", id: user.id }, result: "logged_in" },
				{ actor: { kind: "user", id: user.id }, result: "user_created" },
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.createInvitation",
					workspace: API_INSTANCE_WORKSPACE,
					result: "succeeded",
					role: "editor",
				},
			],
			nextCursor: null,
		});
	});
});
