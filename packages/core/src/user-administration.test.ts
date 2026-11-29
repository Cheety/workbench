import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";

const PASSWORD = "correct horse battery staple";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

function callOnInstance(
	api: ApiInstance,
	token: string,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(`/api/operations/${operation}`, JSON.stringify(input), {
		Authorization: `Bearer ${token}`,
	});
}

async function instanceAudit(
	api: ApiInstance,
	adminToken: string,
): Promise<unknown> {
	const response = await callOnInstance(
		api,
		adminToken,
		"core.listInstanceAuditEntries",
		{ limit: 10, cursor: null },
	);
	return response.json();
}

type Session = {
	readonly cookie: string;
	readonly csrfToken: string;
};

const loggedIn = z.object({ csrfToken: z.string() });

function logIn(api: ApiInstance, name: string): Promise<Response> {
	return api.post(
		"/api/session",
		JSON.stringify({ name, password: PASSWORD }),
		{
			"Content-Type": "application/json",
		},
	);
}

async function openSession(api: ApiInstance, name: string): Promise<Session> {
	const response = await logIn(api, name);
	const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
	const { csrfToken } = loggedIn.parse(await response.json());
	return { cookie: `${cookie.name}=${cookie.value}`, csrfToken };
}

function listWorkspacesWith(
	api: ApiInstance,
	session: Session,
): Promise<Response> {
	return api.post(
		"/api/operations/core.listWorkspaces",
		JSON.stringify({ limit: 10, cursor: null }),
		{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
	);
}

function deactivate(
	api: ApiInstance,
	adminToken: string,
	user: string,
): Promise<Response> {
	return callOnInstance(api, adminToken, "core.deactivateUser", { user });
}

describe("deactivating a user", () => {
	test("ends every session of the user at once and audits the user as the subject", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		const sessions = [
			await openSession(api, "alice"),
			await openSession(api, "alice"),
		];
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));

		const response = await deactivate(api, admin.token, alice);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: alice,
			name: "alice",
			createdAt: "2026-11-26T08:00:00.000Z",
			deactivatedAt: "2026-11-26T09:00:00.000Z",
		});
		for (const session of sessions)
			expect((await listWorkspacesWith(api, session)).status).toBe(401);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "request not authenticated",
				reason: "deactivated_user",
			}),
		);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.deactivateUser",
					workspace: null,
					result: "succeeded",
					member: { kind: "user", id: alice },
				},
				{ actor: { kind: "user", id: alice }, result: "logged_in" },
				{ actor: { kind: "user", id: alice }, result: "logged_in" },
			],
		});
	});

	test("denies an actor that is not an instance admin, even the owner of a workspace, and leaves the user active", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const alice = await api.createUser("alice", PASSWORD);
		const session = await openSession(api, "alice");

		const response = await deactivate(api, owner.token, alice);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
		expect((await listWorkspacesWith(api, session)).status).toBe(200);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					operation: "core.deactivateUser",
					result: "denied",
					reason: "not_instance_admin",
				},
				{ result: "logged_in" },
			],
		});
	});

	test("denies a user that is not an instance admin from deactivating another user", async () => {
		const api = await startInstance();
		const alice = await api.createUser("alice", PASSWORD);
		await api.createUser("bob", PASSWORD);
		const bob = await openSession(api, "bob");

		const response = await api.post(
			"/api/operations/core.deactivateUser",
			JSON.stringify({ user: alice }),
			{ Cookie: bob.cookie, "X-CSRF-Token": bob.csrfToken },
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
		expect((await logIn(api, "alice")).status).toBe(200);
	});

	test("denies a user that is an instance admin, so that no limited token locks an instance admin out", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const carol = await api.createInstanceAdminUser("carol", PASSWORD);

		const response = await deactivate(api, admin.token, carol);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.instance_admin_user",
		});
		expect((await logIn(api, "carol")).status).toBe(200);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{ result: "logged_in" },
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.deactivateUser",
					result: "denied",
					reason: "instance_admin_user",
					member: { kind: "user", id: carol },
				},
			],
		});
	});

	test("answers a second deactivation with the time of the first", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));

		const response = await deactivate(api, admin.token, alice);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			deactivatedAt: "2026-11-26T08:00:00.000Z",
		});
	});

	test("rejects a user that does not exist", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await deactivate(
			api,
			admin.token,
			"00000000-0000-4000-8000-00000000ffff",
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "core.user_not_found",
		});
	});
});

describe("logging in as a deactivated user", () => {
	test("fails like wrong credentials even with the right password, and audits why", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);

		const response = await logIn(api, "alice");

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			code: "invalid_credentials",
		});
		expect(response.headers.has("Set-Cookie")).toBe(false);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "login failed",
				reason: "deactivated_user",
				user: alice,
			}),
		);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "user", id: alice },
					result: "login_failed",
					reason: "deactivated_user",
				},
				{ operation: "core.deactivateUser" },
			],
		});
	});
});
