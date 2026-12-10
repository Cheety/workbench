import { afterEach, describe, expect, test } from "bun:test";
import {
	DATABASE_CAPABILITY,
	defineOperation,
	definePlugin,
} from "@workbench/sdk";
import { SQL } from "bun";
import { z } from "zod";
import type { PluginPackage } from "./kernel.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";

const PASSWORD = "correct horse battery staple";

const instances: ApiInstance[] = [];

afterEach(async () => {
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

async function startInstance(
	plugins: readonly PluginPackage[] = [],
): Promise<ApiInstance> {
	const instance = await startApiInstance(plugins);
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

type EventsLock = {
	untilACallWaits(): Promise<void>;
	release(): Promise<void>;
};

async function lockEvents(api: ApiInstance): Promise<EventsLock> {
	const blocker = new SQL(api.database.url, { max: 1 });
	const observer = new SQL(api.database.url, { max: 1 });
	const connection = await blocker.reserve();
	await connection`BEGIN`;
	await connection`LOCK TABLE core.events IN EXCLUSIVE MODE`;
	return {
		untilACallWaits: () => untilACallWaitsForALock(observer),
		release: async () => {
			await connection`COMMIT`;
			connection.release();
			await blocker.close();
			await observer.close();
		},
	};
}

const MOST_LOCK_POLLS = 1000;

class CallNotWaitingError extends Error {
	constructor() {
		super(`no call waited for a lock after ${MOST_LOCK_POLLS} polls`);
		this.name = "CallNotWaitingError";
	}
}

async function untilACallWaitsForALock(observer: SQL): Promise<void> {
	for (let polls = 0; polls < MOST_LOCK_POLLS; polls += 1) {
		const waiting = await observer`
			SELECT FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`;
		if (waiting.length > 0) return;
	}
	throw new CallNotWaitingError();
}

describe("logging in while a deactivation of the user is running", () => {
	test("opens a session that fails once the deactivation has committed", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await onWorkspace(
			api,
			{ Authorization: `Bearer ${admin.token}` },
			"core.grantMembership",
			{ actor: { kind: "user", id: alice }, role: "editor" },
		);
		const events = await lockEvents(api);
		const deactivating = deactivate(api, admin.token, alice);
		await events.untilACallWaits();
		const login = await logIn(api, "alice");
		await events.release();
		const deactivated = await deactivating;
		const cookie = Bun.Cookie.parse(login.headers.get("Set-Cookie") ?? "");
		const { csrfToken } = loggedIn.parse(await login.json());

		const response = await listWorkspacesWith(api, {
			cookie: `${cookie.name}=${cookie.value}`,
			csrfToken,
		});

		expect([login.status, deactivated.status]).toEqual([200, 200]);
		expect(response.status).toBe(401);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "request not authenticated",
				reason: "deactivated_user",
			}),
		);
	});
});

describe("granting a membership to a deactivated user", () => {
	test("is rejected, and the user gets no membership", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);

		const response = await api.post(
			`/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/core.grantMembership`,
			JSON.stringify({ actor: { kind: "user", id: alice }, role: "editor" }),
			{ Authorization: `Bearer ${admin.token}` },
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.user_deactivated",
		});
		expect(
			await api.database.sql`
				SELECT role FROM core.memberships
				WHERE actor_kind = 'user' AND actor_id = ${alice}`,
		).toEqual([]);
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

const writeNote = defineOperation({
	name: "writeNote",
	kind: "mutation",
	target: "workspace",
	right: "acme/jottings.note.write",
	input: z.object({ text: z.string() }),
	output: z.object({ id: z.string() }),
	execute: async ({ text }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO notes (id, text, writer_kind, writer_id) VALUES (${id}, ${text}, ${ctx.actor.kind}, ${ctx.actor.id})`;
		return { id };
	},
});

const listNotes = defineOperation({
	name: "listNotes",
	kind: "query",
	target: "workspace",
	right: "acme/jottings.note.write",
	input: z.object({}),
	output: z.object({
		notes: z.array(
			z.object({
				text: z.string(),
				writer: z.object({ kind: z.string(), id: z.string() }),
			}),
		),
	}),
	execute: async (_input, ctx) => {
		const rows = z
			.array(
				z.object({
					text: z.string(),
					writer_kind: z.string(),
					writer_id: z.string(),
				}),
			)
			.parse(
				await ctx.sql`SELECT text, writer_kind, writer_id FROM notes ORDER BY text`,
			);
		return {
			notes: rows.map((row) => ({
				text: row.text,
				writer: { kind: row.writer_kind, id: row.writer_id },
			})),
		};
	},
});

const jottings: PluginPackage = {
	packageName: "@workbench/plugin-jottings",
	pluginId: "acme/jottings",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/jottings", capabilities: [DATABASE_CAPABILITY] },
			rights: [
				{ name: "acme/jottings.note.write", defaultRoles: ["owner", "editor"] },
			],
			operations: [writeNote, listNotes],
			settings: [
				{
					key: "wordWrap",
					schema: z.boolean(),
					levels: ["user"],
					default: true,
				},
			],
		}),
	loadMigrations: async () => [
		{
			name: "0001_create_notes.sql",
			sql: "CREATE TABLE notes (id uuid PRIMARY KEY, text text NOT NULL, writer_kind text NOT NULL, writer_id text NOT NULL);",
		},
	],
};

function onWorkspace(
	api: ApiInstance,
	headers: Record<string, string>,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(
		`/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/${operation}`,
		JSON.stringify(input),
		headers,
	);
}

function deleteUser(
	api: ApiInstance,
	adminToken: string,
	user: string,
): Promise<Response> {
	return callOnInstance(api, adminToken, "core.deleteUser", { user });
}

const auditedMembers = z.object({
	entries: z.array(
		z.object({
			operation: z.string().nullish(),
			member: z.object({ kind: z.string(), id: z.string() }).nullish(),
		}),
	),
});

async function pseudonymOfDeactivatedUser(
	api: ApiInstance,
	adminToken: string,
): Promise<string> {
	const { entries } = auditedMembers.parse(
		await instanceAudit(api, adminToken),
	);
	const deactivation = entries.find(
		({ operation }) => operation === "core.deactivateUser",
	);
	return z.string().parse(deactivation?.member?.id);
}

const coreTableRow = z.object({ table_name: z.string() });

async function coreRowsNaming(
	api: ApiInstance,
	text: string,
): Promise<string[]> {
	const tables = z.array(coreTableRow).parse(
		await api.database.sql`
				SELECT table_name FROM information_schema.tables
				WHERE table_schema = 'core' AND table_type = 'BASE TABLE'
				ORDER BY table_name`,
	);
	const naming: string[] = [];
	for (const { table_name } of tables) {
		const rows = z
			.array(z.object({ row: z.string() }))
			.parse(
				await api.database.sql.unsafe(
					`SELECT row_to_json(t)::text AS row FROM core."${table_name}" t`,
				),
			);
		for (const { row } of rows)
			if (row.includes(text)) naming.push(`${table_name}: ${row}`);
	}
	return naming;
}

describe("deleting a deactivated user for good", () => {
	test("names only a pseudonym instead of the user in the audit and keeps the content of the user", async () => {
		const api = await startInstance([jottings]);
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueToken("owner");
		const alice = await api.createUser("alice", PASSWORD);
		await onWorkspace(
			api,
			{ Authorization: `Bearer ${admin.token}` },
			"core.grantMembership",
			{ actor: { kind: "user", id: alice }, role: "editor" },
		);
		const session = await openSession(api, "alice");
		await onWorkspace(
			api,
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
			"acme/jottings.writeNote",
			{ text: "minutes of the kick-off" },
		);
		await deactivate(api, admin.token, alice);
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));

		const response = await deleteUser(api, admin.token, alice);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			deletedAt: "2026-11-26T09:00:00.000Z",
		});
		const pseudonym = await pseudonymOfDeactivatedUser(api, admin.token);
		expect(pseudonym).not.toBe(alice);
		const pseudonymous = { kind: "user", id: pseudonym };
		const audit = await instanceAudit(api, admin.token);
		expect(JSON.stringify(audit)).not.toContain(alice);
		expect(audit).toMatchObject({
			entries: [
				{ operation: "core.deleteUser", member: null },
				{ operation: "core.deactivateUser", member: pseudonymous },
				{ actor: pseudonymous, operation: "acme/jottings.writeNote" },
				{ actor: pseudonymous, result: "logged_in" },
				{ operation: "core.grantMembership", member: pseudonymous },
			],
		});
		const notes = await onWorkspace(
			api,
			{ Authorization: `Bearer ${owner}` },
			"acme/jottings.listNotes",
			{},
		);
		expect(await notes.json()).toEqual({
			notes: [
				{
					text: "minutes of the kick-off",
					writer: { kind: "user", id: alice },
				},
			],
		});
	});

	test("leaves the pseudonym in no record but the audit entries of the user, even under an Idempotency-Key", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);

		const response = await api.post(
			"/api/operations/core.deleteUser",
			JSON.stringify({ user: alice }),
			{
				Authorization: `Bearer ${admin.token}`,
				"Idempotency-Key": "delete-alice",
			},
		);

		expect(response.status).toBe(200);
		const pseudonym = await pseudonymOfDeactivatedUser(api, admin.token);
		expect(await response.text()).not.toContain(pseudonym);
		expect(await coreRowsNaming(api, pseudonym)).toEqual([
			expect.stringMatching(/^audit_entries: /),
		]);
	});

	test("removes the user, so that the name logs in no more and is free again", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);

		await deleteUser(api, admin.token, alice);

		expect((await logIn(api, "alice")).status).toBe(401);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "login failed",
				reason: "unknown_user",
			}),
		);
		expect(await api.createUser("alice", PASSWORD)).not.toBe(alice);
	});

	test("removes the memberships, sessions, layouts, setting values, shortcuts, secrets and Idempotency-Keys of the user", async () => {
		const api = await startInstance([jottings]);
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		await onWorkspace(
			api,
			{ Authorization: `Bearer ${admin.token}` },
			"core.grantMembership",
			{ actor: { kind: "user", id: alice }, role: "editor" },
		);
		const session = await openSession(api, "alice");
		await onWorkspace(
			api,
			{
				Cookie: session.cookie,
				"X-CSRF-Token": session.csrfToken,
				"Idempotency-Key": "first-note",
			},
			"acme/jottings.writeNote",
			{ text: "minutes of the kick-off" },
		);
		await onWorkspace(
			api,
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
			"core.saveLayout",
			{ layoutPlugin: "workbench/default-layout", regions: {} },
		);
		await api.post(
			"/api/operations/core.setUserSetting",
			JSON.stringify({ setting: "acme/jottings.wordWrap", value: false }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);
		await api.post(
			"/api/operations/core.setShortcut",
			JSON.stringify({
				command: "acme/jottings.writeNote",
				shortcut: "Ctrl+Alt+J",
			}),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);
		const secret = await api.post(
			"/api/operations/core.setPersonalSecret",
			JSON.stringify({ name: "forge.token", value: "ghp_alice" }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);
		expect(secret.status).toBe(200);
		expect(
			await api.database.sql`SELECT scope, user_id FROM core.secrets`,
		).toEqual([{ scope: "user", user_id: alice }]);
		await deactivate(api, admin.token, alice);

		await deleteUser(api, admin.token, alice);

		expect(
			await api.database.sql`
				SELECT 'membership' AS kept FROM core.memberships WHERE actor_kind = 'user'
				UNION ALL SELECT 'session' FROM core.sessions
				UNION ALL SELECT 'layout' FROM core.layouts
				UNION ALL SELECT 'setting value' FROM core.user_setting_values
				UNION ALL SELECT 'shortcut' FROM core.shortcuts
				UNION ALL SELECT 'secret' FROM core.secrets
				UNION ALL SELECT 'idempotency key' FROM core.idempotency_keys WHERE actor_kind = 'user'`,
		).toEqual([]);
	});

	test("rejects a user that is not deactivated, and leaves the user", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);

		const response = await deleteUser(api, admin.token, alice);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.user_not_deactivated",
		});
		expect((await logIn(api, "alice")).status).toBe(200);
	});

	test("denies an actor that is not an instance admin and leaves the user", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const alice = await api.createUser("alice", PASSWORD);
		await deactivate(api, admin.token, alice);

		const response = await deleteUser(api, owner.token, alice);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					operation: "core.deleteUser",
					result: "denied",
					reason: "not_instance_admin",
				},
				{
					operation: "core.deactivateUser",
					member: { kind: "user", id: alice },
				},
			],
		});
	});

	test("denies a deactivated user that the instance config names as an instance admin, and keeps the user", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const carol = await api.createInstanceAdminUser("carol", PASSWORD);
		await api.database
			.sql`UPDATE core.users SET deactivated_at = created_at WHERE id = ${carol}`;

		const response = await deleteUser(api, admin.token, carol);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.instance_admin_user",
		});
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.deleteUser",
					result: "denied",
					reason: "instance_admin_user",
					member: { kind: "user", id: carol },
				},
			],
		});
		expect(
			await api.database.sql`SELECT name FROM core.users WHERE id = ${carol}`,
		).toEqual([{ name: "carol" }]);
	});

	test("rejects a user that does not exist", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await deleteUser(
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

const listedUsers = z.object({
	users: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			createdAt: z.string(),
			deactivatedAt: z.string().nullable(),
		}),
	),
	nextCursor: z.string().nullable(),
});

async function listUsers(
	api: ApiInstance,
	adminToken: string,
	page: { readonly limit: number; readonly cursor: string | null },
): Promise<z.infer<typeof listedUsers>> {
	const response = await callOnInstance(
		api,
		adminToken,
		"core.listUsers",
		page,
	);
	return listedUsers.parse(await response.json());
}

describe("listing users", () => {
	test("names every user with its creation and deactivation, the newest first", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));
		const alice = await api.createUser("alice", PASSWORD);
		api.setClock(new Date("2026-11-26T10:00:00.000Z"));
		const bob = await api.createUser("bob", PASSWORD);
		api.setClock(new Date("2026-11-26T11:00:00.000Z"));
		await deactivate(api, admin.token, bob);

		const listed = await listUsers(api, admin.token, {
			limit: 10,
			cursor: null,
		});

		expect(listed).toEqual({
			users: [
				{
					id: bob,
					name: "bob",
					createdAt: "2026-11-26T10:00:00.000Z",
					deactivatedAt: "2026-11-26T11:00:00.000Z",
				},
				{
					id: alice,
					name: "alice",
					createdAt: "2026-11-26T09:00:00.000Z",
					deactivatedAt: null,
				},
			],
			nextCursor: null,
		});
	});

	test("pages through users created at the same time without gaps or duplicates", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const created = [
			await api.createUser("alice", PASSWORD),
			await api.createUser("bob", PASSWORD),
			await api.createUser("carol", PASSWORD),
			await api.createUser("dave", PASSWORD),
			await api.createUser("erin", PASSWORD),
		];

		const first = await listUsers(api, admin.token, { limit: 2, cursor: null });
		const second = await listUsers(api, admin.token, {
			limit: 2,
			cursor: first.nextCursor,
		});
		const third = await listUsers(api, admin.token, {
			limit: 2,
			cursor: second.nextCursor,
		});

		expect([
			first.users.length,
			second.users.length,
			third.users.length,
		]).toEqual([2, 2, 1]);
		expect(third.nextCursor).toBeNull();
		expect(
			[...first.users, ...second.users, ...third.users]
				.map(({ id }) => id)
				.toSorted(),
		).toEqual(created.toSorted());
	});

	test("leaves out a deleted user", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await api.createUser("alice", PASSWORD);
		const bob = await api.createUser("bob", PASSWORD);
		await deactivate(api, admin.token, alice);
		await deleteUser(api, admin.token, alice);

		const listed = await listUsers(api, admin.token, {
			limit: 10,
			cursor: null,
		});

		expect(listed.users.map(({ id }) => id)).toEqual([bob]);
	});

	test("rejects a cursor that names no position in the list", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(api, admin.token, "core.listUsers", {
			limit: 2,
			cursor: "not-a-cursor",
		});

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.invalid_cursor",
		});
	});

	test("denies a service account that is not an instance admin and audits the refusal", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");

		const response = await callOnInstance(api, owner.token, "core.listUsers", {
			limit: 10,
			cursor: null,
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					operation: "core.listUsers",
					result: "denied",
					reason: "not_instance_admin",
				},
			],
		});
	});

	test("denies the session of a user that is not an instance admin", async () => {
		const api = await startInstance();
		await api.createUser("alice", PASSWORD);
		const session = await openSession(api, "alice");

		const response = await api.post(
			"/api/operations/core.listUsers",
			JSON.stringify({ limit: 10, cursor: null }),
			{ Cookie: session.cookie, "X-CSRF-Token": session.csrfToken },
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
	});
});
