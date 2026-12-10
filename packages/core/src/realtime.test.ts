import { afterEach, describe, expect, test } from "bun:test";
import {
	actorId,
	defineOperation,
	definePlugin,
	OperationError,
	workspaceId,
} from "@workbench/sdk";
import * as Y from "yjs";
import { z } from "zod";
import type { PluginPackage } from "./kernel.ts";
import { grantMembership } from "./memberships.ts";
import { roleName } from "./role-name.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";
import { RealtimeClient } from "./testing/realtime-client.ts";
import { createWorkspace } from "./workspaces.ts";

const WORKSPACE = API_INSTANCE_WORKSPACE;

const OTHER_WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000bbbb");

const ENTRIES_CHANNEL = "acme/ledger.entries";

const ENTRY_OBJECT = {
	plugin: "acme/ledger",
	type: "entry",
	id: "00000000-0000-4000-8000-000000000001",
} as const;

const OTHER_ENTRY_OBJECT = {
	plugin: "acme/ledger",
	type: "entry",
	id: "00000000-0000-4000-8000-000000000002",
} as const;

const NOW = new Date("2026-11-26T08:00:00.000Z");

const PASSWORD = "correct horse battery staple";

const addEntry = defineOperation({
	name: "addEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ entry: z.string() }),
	output: z.object({ added: z.boolean() }),
	execute: async ({ entry }, ctx) => {
		await ctx.realtime.publish("entries", { added: entry });
		return { added: true };
	},
});

const rejectEntry = defineOperation({
	name: "rejectEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ entry: z.string() }),
	output: z.object({ added: z.boolean() }),
	execute: async ({ entry }, ctx) => {
		await ctx.realtime.publish("entries", { added: entry });
		throw new OperationError("rejected", "entry_rejected", "no entry today");
	},
});

const readEntries = defineOperation({
	name: "readEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({}),
	output: z.object({ read: z.boolean() }),
	execute: async (_input, ctx) => {
		await ctx.realtime.publish("entries", { read: true });
		return { read: true };
	},
});

const objectRef = z.object({
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
});

const presenceOutput = z.object({
	present: z
		.array(
			z.object({
				actor: z.object({ kind: z.string(), id: z.string() }),
				cursor: z.unknown(),
				selection: z.unknown(),
			}),
		)
		.readonly(),
});

const readPresence = defineOperation({
	name: "readPresence",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ object: objectRef }),
	output: presenceOutput,
	execute: async ({ object }, ctx) => ({
		present: await ctx.realtime.presence(object),
	}),
});

const notePresence = defineOperation({
	name: "notePresence",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ object: objectRef }),
	output: presenceOutput,
	execute: async ({ object }, ctx) => ({
		present: await ctx.realtime.presence(object),
	}),
});

const ENTRY_ADD = "acme/ledger.entry.add";

const ENTRY_READ = "acme/ledger.entry.read";

function drafting(name: string, read: string) {
	return defineOperation({
		name,
		kind: "mutation",
		target: "workspace",
		right: ENTRY_ADD,
		input: z.object({ id: z.string() }),
		output: z.object({ drafted: z.boolean() }),
		execute: async ({ id }, ctx) => {
			await ctx.objects.register([{ type: "entry", id, title: "Draft" }]);
			await ctx.collab.bind({ type: "entry", id }, { read, edit: ENTRY_ADD });
			return { drafted: true };
		},
	});
}

const countEntries = defineOperation({
	name: "countEntries",
	kind: "query",
	target: "workspace",
	right: ENTRY_READ,
	input: z.object({}),
	output: z.object({ count: z.number() }),
	execute: async () => ({ count: 0 }),
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/ledger" },
			rights: [
				{ name: ENTRY_ADD, defaultRoles: ["owner", "editor"] },
				{ name: ENTRY_READ, defaultRoles: ["owner", "editor", "viewer"] },
			],
			operations: [
				addEntry,
				rejectEntry,
				readEntries,
				countEntries,
				readPresence,
				notePresence,
				drafting("draftEntry", ENTRY_READ),
				drafting("draftPrivateEntry", ENTRY_ADD),
				drafting("draftUnguardedEntry", "acme/ledger.entry.unused"),
			],
		}),
};

const instances: ApiInstance[] = [];

const clients: RealtimeClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startLedgerInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([ledger]);
	instances.push(instance);
	return instance;
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

async function connect(
	api: ApiInstance,
	headers: Record<string, string>,
): Promise<RealtimeClient> {
	const client = await RealtimeClient.connect(
		`${api.url.replace("http", "ws")}/api/realtime`,
		headers,
	);
	clients.push(client);
	return client;
}

function call(
	api: ApiInstance,
	token: string,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(
		`/api/workspaces/${WORKSPACE}/operations/${operation}`,
		JSON.stringify(input),
		bearer(token),
	);
}

function callOnInstance(
	api: ApiInstance,
	token: string,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(
		`/api/operations/${operation}`,
		JSON.stringify(input),
		bearer(token),
	);
}

function addEntryAs(api: ApiInstance, token: string, entry: string) {
	return call(api, token, "acme/ledger.addEntry", { entry });
}

const loggedIn = z.object({ user: z.object({ id: z.string() }) });

type LoggedInUser = { readonly id: string; readonly cookie: string };

async function logInMember(
	api: ApiInstance,
	name: string,
): Promise<LoggedInUser> {
	await api.createUser(name, PASSWORD);
	const response = await api.post(
		"/api/session",
		JSON.stringify({ name, password: PASSWORD }),
		{ "Content-Type": "application/json" },
	);
	const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
	const { user } = loggedIn.parse(await response.json());
	await grantMembership(api.database.sql, {
		workspace: WORKSPACE,
		actor: { kind: "user", id: actorId(user.id) },
		role: roleName("viewer"),
		createdAt: NOW,
	});
	return { id: user.id, cookie: `${cookie.name}=${cookie.value}` };
}

async function createOtherWorkspace(api: ApiInstance): Promise<void> {
	await createWorkspace(api.database.sql, {
		id: OTHER_WORKSPACE,
		name: "Other",
		createdAt: NOW,
	});
}

function subscribed(workspace: string, channel: string) {
	return { type: "subscribed", workspace, channel };
}

function ended(workspace: string, channel: string) {
	return { type: "ended", workspace, channel, reason: "access_revoked" };
}

function refused(workspace: string, channel: string, reason: string) {
	return { type: "refused", workspace, channel, reason };
}

function entryMessage(entry: string) {
	return {
		type: "message",
		workspace: WORKSPACE,
		channel: ENTRIES_CHANNEL,
		payload: { added: entry },
	};
}

type TableContents = { readonly table: string; readonly digest: string };

function contentsOfEveryTable(api: ApiInstance): Promise<TableContents[]> {
	return api.database.sql`
		SELECT
			format('%I.%I', schemaname, tablename) AS "table",
			md5(query_to_xml(
				format(
					'SELECT coalesce(string_agg(t::text, ''|'' ORDER BY t::text), '''') AS rows FROM %I.%I AS t',
					schemaname,
					tablename
				),
				false,
				false,
				''
			)::text) AS digest
		FROM pg_tables
		WHERE schemaname <> 'information_schema' AND schemaname NOT LIKE 'pg\_%'
		ORDER BY schemaname, tablename`;
}

describe("the channels of a workspace", () => {
	test("deliver the message of a committed mutation to every subscriber", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const viewer = await api.issueToken("viewer");
		const first = await connect(api, bearer(owner));
		const second = await connect(api, bearer(viewer));
		await first.subscribe(WORKSPACE, ENTRIES_CHANNEL);
		await second.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await addEntryAs(api, owner, "rent");

		expect([await first.next(), await second.next()]).toEqual([
			entryMessage("rent"),
			entryMessage("rent"),
		]);
	});

	test("deliver nothing of a mutation that rolls back", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await call(api, owner, "acme/ledger.rejectEntry", { entry: "loan" });
		await addEntryAs(api, owner, "rent");

		expect(await client.next()).toEqual(entryMessage("rent"));
	});

	test("deliver a message only to the subscribers of its workspace and channel", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: owner.serviceAccountId },
			role: roleName("owner"),
			createdAt: NOW,
		});
		const client = await connect(api, bearer(owner.token));
		await client.subscribe(OTHER_WORKSPACE, ENTRIES_CHANNEL);
		await client.subscribe(WORKSPACE, "acme/ledger.budgets");
		const unsubscribed = await connect(api, bearer(owner.token));
		await unsubscribed.subscribe(WORKSPACE, ENTRIES_CHANNEL);
		unsubscribed.send({
			type: "unsubscribe",
			workspace: WORKSPACE,
			channel: ENTRIES_CHANNEL,
		});
		await unsubscribed.subscribe(WORKSPACE, "acme/ledger.budgets");
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await addEntryAs(api, owner.token, "rent");
		await call(api, owner.token, "acme/ledger.addEntry", { entry: "loan" });

		expect([
			await client.next(),
			await client.next(),
			await unsubscribed.subscribe(WORKSPACE, "acme/ledger.budgets"),
		]).toEqual([
			entryMessage("rent"),
			entryMessage("loan"),
			subscribed(WORKSPACE, "acme/ledger.budgets"),
		]);
	});

	test("refuse a subscription of an actor who is no member of the workspace", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		await createOtherWorkspace(api);
		const client = await connect(api, bearer(owner));

		const answer = await client.subscribe(OTHER_WORKSPACE, ENTRIES_CHANNEL);

		expect(answer).toEqual(
			refused(OTHER_WORKSPACE, ENTRIES_CHANNEL, "workspace_not_found"),
		);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "realtime subscription refused",
				workspace: OTHER_WORKSPACE,
				channel: ENTRIES_CHANNEL,
				reason: "workspace_not_found",
			}),
		);
	});

	test("refuse a subscription to a workspace outside the scope of the token", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const created = await callOnInstance(api, owner, "core.createApiToken", {
			operations: null,
			workspaces: [OTHER_WORKSPACE],
			validDays: 7,
		});
		const { token } = z
			.object({ token: z.string() })
			.parse(await created.json());
		const client = await connect(api, bearer(token));

		const answer = await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		expect(answer).toEqual(
			refused(WORKSPACE, ENTRIES_CHANNEL, "workspace_outside_token_scope"),
		);
	});

	test("refuse a connection's subscription beyond its hundredth", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));
		for (let channel = 1; channel <= 100; channel += 1)
			await client.subscribe(WORKSPACE, `acme/ledger.entries-${channel}`);

		const answer = await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		expect(answer).toEqual(
			refused(WORKSPACE, ENTRIES_CHANNEL, "too_many_subscriptions"),
		);
	});

	test.each([
		["no plugin", "entries"],
		["an upper case name", "acme/ledger.Entries"],
		["an empty name", "acme/ledger."],
	])("refuse a subscription to a channel with %s", async (_case, channel) => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));

		const answer = await client.subscribe(WORKSPACE, channel);

		expect(answer).toEqual(refused(WORKSPACE, channel, "invalid_channel"));
	});
});

describe("a subscription to a channel", () => {
	test("ends once the instance admin revokes the membership of its actor", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const viewer = await api.issueIdentifiedToken("viewer");
		const client = await connect(api, bearer(viewer.token));
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: viewer.serviceAccountId },
		});

		expect(await client.next()).toEqual(ended(WORKSPACE, ENTRIES_CHANNEL));
		expect(await client.subscribe(WORKSPACE, ENTRIES_CHANNEL)).toEqual(
			refused(WORKSPACE, ENTRIES_CHANNEL, "workspace_not_found"),
		);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "realtime subscription ended",
				actor: { kind: "service_account", id: viewer.serviceAccountId },
				workspace: WORKSPACE,
				channel: ENTRIES_CHANNEL,
				reason: "access_revoked",
			}),
		);
	});

	test("stays when the membership of another actor is revoked", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const client = await connect(api, bearer(owner));
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: viewer.serviceAccountId },
		});
		await addEntryAs(api, owner, "rent");

		expect(await client.next()).toEqual(entryMessage("rent"));
	});

	test("ends once the instance admin puts its workspace in the trash", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await callOnInstance(api, admin.token, "core.deleteWorkspace", {
			workspace: WORKSPACE,
		});

		expect(await client.next()).toEqual(ended(WORKSPACE, ENTRIES_CHANNEL));
	});

	test("ends once the instance admin deactivates its service account", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const viewer = await api.issueIdentifiedToken("viewer");
		const client = await connect(api, bearer(viewer.token));
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await callOnInstance(api, admin.token, "core.deactivateServiceAccount", {
			serviceAccount: viewer.serviceAccountId,
		});

		expect(await client.next()).toEqual(ended(WORKSPACE, ENTRIES_CHANNEL));
	});

	test("ends once the instance admin deactivates its user", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const alice = await logInMember(api, "alice");
		const client = await connect(api, {
			Cookie: alice.cookie,
			Origin: api.url,
		});
		await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		await callOnInstance(api, admin.token, "core.deactivateUser", {
			user: alice.id,
		});

		expect(await client.next()).toEqual(ended(WORKSPACE, ENTRIES_CHANNEL));
	});
});

describe("the realtime path", () => {
	test("opens a WebSocket for a session cookie from the instance's own origin", async () => {
		const api = await startLedgerInstance();
		const alice = await logInMember(api, "alice");
		const client = await connect(api, {
			Cookie: alice.cookie,
			Origin: api.url,
		});

		const answer = await client.subscribe(WORKSPACE, ENTRIES_CHANNEL);

		expect(answer).toEqual(subscribed(WORKSPACE, ENTRIES_CHANNEL));
	});

	test("refuses a session cookie from a foreign origin with 403 foreign_origin", async () => {
		const api = await startLedgerInstance();
		const alice = await logInMember(api, "alice");

		const response = await fetch(`${api.url}/api/realtime`, {
			headers: {
				Cookie: alice.cookie,
				Origin: "https://elsewhere.example",
			},
		});

		expect([response.status, await response.json()]).toEqual([
			403,
			expect.objectContaining({ code: "foreign_origin" }),
		]);
	});

	test("closes a WebSocket that sends a frame it does not know with code 1008", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));

		client.send({ type: "publish", workspace: WORKSPACE, channel: "x" });

		await expect(client.next()).rejects.toThrow(
			"the realtime connection closed with code 1008",
		);
	});

	test("closes an open WebSocket with code 1001 when the instance stops", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));

		await api.stop();

		await expect(client.next()).rejects.toThrow(
			"the realtime connection closed with code 1001",
		);
	});

	test("refuses a request without credentials with 401", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("GET", "/api/realtime");

		expect(response.status).toBe(401);
	});

	test("refuses an authenticated request that is no WebSocket upgrade with 400 websocket_required", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");

		const response = await fetch(`${api.url}/api/realtime`, {
			headers: bearer(owner),
		});

		expect([response.status, await response.json()]).toEqual([
			400,
			expect.objectContaining({ code: "websocket_required" }),
		]);
	});
});

describe("publishing on a channel", () => {
	test("fails a query with 500 internal_error", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");

		const response = await call(api, owner, "acme/ledger.readEntries", {});

		expect(response.status).toBe(500);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				error: expect.objectContaining({
					name: "RealtimePublishedByQueryError",
				}),
			}),
		);
	});
});

describe("presence in an object", () => {
	test("shows two clients in the same object to each other with cursor and selection, and updates them", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const first = await connect(api, bearer(owner.token));
		const second = await connect(api, bearer(viewer.token));

		const firstInitial = await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { line: 1, column: 2 },
			selection: { start: 2, end: 2 },
		});
		const secondJoined = await second.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { line: 4, column: 1 },
			selection: { start: 10, end: 15 },
		});
		const firstSawSecond = await first.next();

		const firstUpdated = await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { line: 2, column: 5 },
			selection: { start: 5, end: 9 },
		});
		const secondSawUpdate = await second.next();

		expect(firstInitial).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: { line: 1, column: 2 },
					selection: { start: 2, end: 2 },
				},
			],
		});
		const bothPresent = {
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: { line: 1, column: 2 },
					selection: { start: 2, end: 2 },
				},
				{
					actor: { kind: "service_account", id: viewer.serviceAccountId },
					cursor: { line: 4, column: 1 },
					selection: { start: 10, end: 15 },
				},
			],
		};
		expect(secondJoined).toEqual(bothPresent);
		expect(firstSawSecond).toEqual(bothPresent);
		const bothAfterUpdate = {
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: { line: 2, column: 5 },
					selection: { start: 5, end: 9 },
				},
				{
					actor: { kind: "service_account", id: viewer.serviceAccountId },
					cursor: { line: 4, column: 1 },
					selection: { start: 10, end: 15 },
				},
			],
		};
		expect(firstUpdated).toEqual(bothAfterUpdate);
		expect(secondSawUpdate).toEqual(bothAfterUpdate);
	});

	test("removes a client's presence when it leaves the object or closes its socket", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		const editor = await api.issueIdentifiedToken("editor");
		const viewer = await api.issueIdentifiedToken("viewer");
		const first = await connect(api, bearer(owner.token));
		const second = await connect(api, bearer(editor.token));
		const third = await connect(api, bearer(viewer.token));
		await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: [1, 1],
		});
		await second.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: [2, 2],
		});
		await first.next();
		await third.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 3,
			selection: [3, 3],
		});
		await first.next();
		await second.next();

		second.leave(WORKSPACE, ENTRY_OBJECT);
		const afterLeave = [await first.next(), await third.next()];
		third.close();
		const afterClose = await first.next();

		const twoLeft = {
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: [1, 1],
				},
				{
					actor: { kind: "service_account", id: viewer.serviceAccountId },
					cursor: 3,
					selection: [3, 3],
				},
			],
		};
		expect(afterLeave).toEqual([twoLeft, twoLeft]);
		expect(afterClose).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: [1, 1],
				},
			],
		});
	});

	test("isolates presence per workspace and object", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: owner.serviceAccountId },
			role: roleName("owner"),
			createdAt: NOW,
		});
		const client = await connect(api, bearer(owner.token));
		await client.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		await client.enter(WORKSPACE, OTHER_ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		const viewer = await api.issueIdentifiedToken("viewer");
		const observer = await connect(api, bearer(viewer.token));

		const entered = await observer.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 3,
			selection: 3,
		});

		expect(entered).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: viewer.serviceAccountId },
					cursor: 3,
					selection: 3,
				},
			],
		});
	});

	test("refuses an actor who is no member of the workspace and exposes no presence data", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: owner.serviceAccountId },
			role: roleName("owner"),
			createdAt: NOW,
		});
		const member = await connect(api, bearer(owner.token));
		await member.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		const outsider = await api.issueToken("owner");
		const outsiderClient = await connect(api, bearer(outsider));

		const answer = await outsiderClient.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});

		expect(answer).toEqual({
			type: "presence_refused",
			workspace: OTHER_WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "workspace_not_found",
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "realtime presence refused",
				workspace: OTHER_WORKSPACE,
				object: ENTRY_OBJECT,
				reason: "workspace_not_found",
			}),
		);
	});

	test("refuses an enter for a workspace outside the scope of the token", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const created = await callOnInstance(api, owner, "core.createApiToken", {
			operations: null,
			workspaces: [OTHER_WORKSPACE],
			validDays: 7,
		});
		const { token } = z
			.object({ token: z.string() })
			.parse(await created.json());
		const client = await connect(api, bearer(token));

		const answer = await client.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});

		expect(answer).toEqual({
			type: "presence_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "workspace_outside_token_scope",
		});
	});

	test.each([
		["no publisher in plugin", { plugin: "ledger", type: "entry", id: "1" }],
		[
			"non-camelCase object type",
			{ plugin: "acme/ledger", type: "Entry", id: "1" },
		],
		["empty object id", { plugin: "acme/ledger", type: "entry", id: "" }],
	])("refuses an enter with %s", async (_case, object) => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));

		const answer = await client.enter(WORKSPACE, object, {
			cursor: 1,
			selection: 1,
		});

		expect(answer).toEqual({
			type: "presence_refused",
			workspace: WORKSPACE,
			object,
			reason: "invalid_object",
		});
	});

	test("ends the presence of an actor when the instance admin revokes its membership and removes it for remaining members", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const ownerClient = await connect(api, bearer(owner.token));
		const viewerClient = await connect(api, bearer(viewer.token));
		await ownerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		await viewerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		await ownerClient.next();

		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: viewer.serviceAccountId },
		});

		expect(await viewerClient.next()).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
		expect(await ownerClient.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: 1,
				},
			],
		});
		expect(
			await viewerClient.enter(WORKSPACE, ENTRY_OBJECT, {
				cursor: 2,
				selection: 2,
			}),
		).toEqual({
			type: "presence_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "workspace_not_found",
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "realtime presence ended",
				actor: { kind: "service_account", id: viewer.serviceAccountId },
				workspace: WORKSPACE,
				object: ENTRY_OBJECT,
				reason: "access_revoked",
			}),
		);
	});

	test("sends a refused non-member nothing of the members updating their presence in the object", async () => {
		const api = await startLedgerInstance();
		const member = await api.issueIdentifiedToken("viewer");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: member.serviceAccountId },
			role: roleName("viewer"),
			createdAt: NOW,
		});
		const memberClient = await connect(api, bearer(member.token));
		await memberClient.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		const outsider = await api.issueIdentifiedToken("viewer");
		const outsiderClient = await connect(api, bearer(outsider.token));
		const refusal = await outsiderClient.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		await memberClient.enter(OTHER_WORKSPACE, ENTRY_OBJECT, {
			cursor: 3,
			selection: 3,
		});

		const nextFrame = await outsiderClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 4,
			selection: 4,
		});

		expect(refusal).toEqual({
			type: "presence_refused",
			workspace: OTHER_WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "workspace_not_found",
		});
		expect(nextFrame).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: outsider.serviceAccountId },
					cursor: 4,
					selection: 4,
				},
			],
		});
	});

	test("sends an actor whose membership the instance admin revoked nothing of the remaining members updating their presence", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const ownerClient = await connect(api, bearer(owner.token));
		const viewerClient = await connect(api, bearer(viewer.token));
		await ownerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		await viewerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		await ownerClient.next();
		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: viewer.serviceAccountId },
		});
		const ended = await viewerClient.next();
		const ownerAfterRevocation = await ownerClient.next();
		await ownerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 3,
			selection: 3,
		});

		const nextFrame = await viewerClient.enter(WORKSPACE, OTHER_ENTRY_OBJECT, {
			cursor: 4,
			selection: 4,
		});

		expect(ended).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
		expect(ownerAfterRevocation).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: 1,
				},
			],
		});
		expect(nextFrame).toEqual({
			type: "presence_refused",
			workspace: WORKSPACE,
			object: OTHER_ENTRY_OBJECT,
			reason: "workspace_not_found",
		});
	});

	test("ends every presence when the instance admin puts the workspace in the trash", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));
		await client.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 1, selection: 1 });

		await callOnInstance(api, admin.token, "core.deleteWorkspace", {
			workspace: WORKSPACE,
		});

		expect(await client.next()).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
	});

	test("ends the presence of a deactivated service account and removes it for remaining members", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const ownerClient = await connect(api, bearer(owner.token));
		const viewerClient = await connect(api, bearer(viewer.token));
		await ownerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		await viewerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		await ownerClient.next();

		await callOnInstance(api, admin.token, "core.deactivateServiceAccount", {
			serviceAccount: viewer.serviceAccountId,
		});

		expect(await viewerClient.next()).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
		expect(await ownerClient.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: 1,
				},
			],
		});
	});

	test("ends the presence of a deactivated user and removes it for remaining members", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const alice = await logInMember(api, "alice");
		const ownerClient = await connect(api, bearer(owner.token));
		const aliceClient = await connect(api, {
			Cookie: alice.cookie,
			Origin: api.url,
		});
		await ownerClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 1,
			selection: 1,
		});
		await aliceClient.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: 2,
			selection: 2,
		});
		await ownerClient.next();

		await callOnInstance(api, admin.token, "core.deactivateUser", {
			user: alice.id,
		});

		expect(await aliceClient.next()).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
		expect(await ownerClient.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 1,
					selection: 1,
				},
			],
		});
	});

	test("stores nothing about presence permanently in Postgres", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const first = await connect(api, bearer(owner.token));
		const second = await connect(api, bearer(viewer.token));
		const before = await contentsOfEveryTable(api);

		await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { offset: 3 },
			selection: { start: 3, end: 7 },
		});
		await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { offset: 8 },
			selection: { start: 4, end: 8 },
		});
		await second.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { offset: 1 },
			selection: { start: 1, end: 2 },
		});
		await first.next();
		first.leave(WORKSPACE, ENTRY_OBJECT);
		await second.next();
		second.close();
		const firstAlone = await first.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { offset: 9 },
			selection: { start: 9, end: 9 },
		});
		const after = await contentsOfEveryTable(api);

		expect(firstAlone).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: { offset: 9 },
					selection: { start: 9, end: 9 },
				},
			],
		});
		expect(after).toEqual(before);
	});
});

function base64Of(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

function bytesOf(base64: string): Uint8Array {
	return new Uint8Array(Buffer.from(base64, "base64"));
}

const openedDocument = z.object({
	type: z.literal("document_opened"),
	update: z.string(),
	stateVector: z.string(),
	editable: z.boolean(),
});

const editedDocument = z.object({
	type: z.literal("document_edited"),
	update: z.string(),
});

async function draft(
	api: ApiInstance,
	token: string,
	workspace: string,
	operation: string,
): Promise<void> {
	const response = await api.post(
		`/api/workspaces/${workspace}/operations/acme/ledger.${operation}`,
		JSON.stringify({ id: ENTRY_OBJECT.id }),
		bearer(token),
	);
	expect(response.status).toBe(200);
}

function sendOpenDocument(
	client: RealtimeClient,
	doc: Y.Doc,
	workspace: string,
): Promise<unknown> {
	client.send({
		type: "open_document",
		workspace,
		object: ENTRY_OBJECT,
		stateVector: base64Of(Y.encodeStateVector(doc)),
	});
	return client.next();
}

async function openDocument(
	client: RealtimeClient,
	doc: Y.Doc,
	workspace: string,
): Promise<{ readonly editable: boolean }> {
	const opened = openedDocument.parse(
		await sendOpenDocument(client, doc, workspace),
	);
	Y.applyUpdate(doc, bytesOf(opened.update));
	return { editable: opened.editable };
}

function editDocument(
	client: RealtimeClient,
	update: Uint8Array,
	workspace: string,
): void {
	client.send({
		type: "edit_document",
		workspace,
		object: ENTRY_OBJECT,
		update: base64Of(update),
	});
}

function typedIn(doc: Y.Doc, text: string): Uint8Array {
	const before = Y.encodeStateVector(doc);
	doc.getText("body").insert(0, text);
	return Y.encodeStateAsUpdate(doc, before);
}

async function receiveEdit(client: RealtimeClient, doc: Y.Doc): Promise<void> {
	const edited = editedDocument.parse(await client.next());
	Y.applyUpdate(doc, bytesOf(edited.update));
}

describe("a collab document of an object", () => {
	test("brings two clients that edit it at the same time to the same state", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		const owner = await api.issueToken("owner");
		await draft(api, editor, WORKSPACE, "draftEntry");
		const first = await connect(api, bearer(editor));
		const second = await connect(api, bearer(owner));
		const firstDoc = new Y.Doc();
		const secondDoc = new Y.Doc();
		await openDocument(first, firstDoc, WORKSPACE);
		await openDocument(second, secondDoc, WORKSPACE);

		editDocument(first, typedIn(firstDoc, "Hello"), WORKSPACE);
		editDocument(second, typedIn(secondDoc, "World"), WORKSPACE);
		await receiveEdit(first, firstDoc);
		await receiveEdit(second, secondDoc);

		const firstText = firstDoc.getText("body").toString();
		expect([...firstText].sort().join("")).toBe(
			[..."HelloWorld"].sort().join(""),
		);
		expect(secondDoc.getText("body").toString()).toBe(firstText);
	});

	test("gives a client that opens it later what the others edited", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		const viewer = await api.issueToken("viewer");
		await draft(api, editor, WORKSPACE, "draftEntry");
		const first = await connect(api, bearer(editor));
		const second = await connect(api, bearer(viewer));
		const firstDoc = new Y.Doc();
		const watchingDoc = new Y.Doc();
		await openDocument(first, firstDoc, WORKSPACE);
		await openDocument(second, watchingDoc, WORKSPACE);
		editDocument(first, typedIn(firstDoc, "Plan"), WORKSPACE);
		await receiveEdit(second, watchingDoc);
		const late = await connect(api, bearer(viewer));
		const lateDoc = new Y.Doc();

		await openDocument(late, lateDoc, WORKSPACE);

		expect(lateDoc.getText("body").toString()).toBe("Plan");
	});

	test("refuses an actor who is no member of the workspace and sends it no edits", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: owner.serviceAccountId },
			role: roleName("owner"),
			createdAt: NOW,
		});
		await draft(api, owner.token, OTHER_WORKSPACE, "draftEntry");
		const member = await connect(api, bearer(owner.token));
		const memberDoc = new Y.Doc();
		await openDocument(member, memberDoc, OTHER_WORKSPACE);
		const outsider = await connect(api, bearer(await api.issueToken("owner")));

		const answer = await sendOpenDocument(
			outsider,
			new Y.Doc(),
			OTHER_WORKSPACE,
		);
		editDocument(outsider, typedIn(new Y.Doc(), "Intrusion"), OTHER_WORKSPACE);
		const refusedEdit = await outsider.next();
		const witness = await connect(api, bearer(owner.token));
		const witnessDoc = new Y.Doc();
		await openDocument(witness, witnessDoc, OTHER_WORKSPACE);
		editDocument(member, typedIn(memberDoc, "Secret"), OTHER_WORKSPACE);
		await receiveEdit(witness, witnessDoc);
		const nextToOutsider = await sendOpenDocument(
			outsider,
			new Y.Doc(),
			OTHER_WORKSPACE,
		);

		const refusal = {
			type: "document_refused",
			workspace: OTHER_WORKSPACE,
			object: ENTRY_OBJECT,
		};
		expect(answer).toEqual({ ...refusal, reason: "workspace_not_found" });
		expect(refusedEdit).toEqual({ ...refusal, reason: "document_not_open" });
		expect(witnessDoc.getText("body").toString()).toBe("Secret");
		expect(nextToOutsider).toEqual({
			...refusal,
			reason: "workspace_not_found",
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "realtime document refused",
				workspace: OTHER_WORKSPACE,
				object: ENTRY_OBJECT,
				reason: "workspace_not_found",
			}),
		);
	});

	test("refuses an update Yjs cannot read and gives a later client nothing of it", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		await draft(api, editor, WORKSPACE, "draftEntry");
		const client = await connect(api, bearer(editor));
		await openDocument(client, new Y.Doc(), WORKSPACE);

		editDocument(client, new Uint8Array([0xff, 0xff, 0xff, 0xff]), WORKSPACE);
		const answer = await client.next();
		const late = await connect(api, bearer(editor));
		const lateDoc = new Y.Doc();
		await openDocument(late, lateDoc, WORKSPACE);

		expect(answer).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "invalid_update",
		});
		expect(Y.encodeStateAsUpdate(lateDoc)).toEqual(
			Y.encodeStateAsUpdate(new Y.Doc()),
		);
	});

	test("lets a viewer read it read-only and receive the edits of an editor", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		const viewer = await api.issueToken("viewer");
		await draft(api, editor, WORKSPACE, "draftEntry");
		const editing = await connect(api, bearer(editor));
		const reading = await connect(api, bearer(viewer));
		const editorDoc = new Y.Doc();
		const viewerDoc = new Y.Doc();
		const editorOpened = await openDocument(editing, editorDoc, WORKSPACE);

		const viewerOpened = await openDocument(reading, viewerDoc, WORKSPACE);
		editDocument(editing, typedIn(editorDoc, "Visible"), WORKSPACE);
		await receiveEdit(reading, viewerDoc);

		expect([editorOpened, viewerOpened]).toEqual([
			{ editable: true },
			{ editable: false },
		]);
		expect(viewerDoc.getText("body").toString()).toBe("Visible");
	});

	test("refuses an edit of a viewer, whose role lacks the edit right, as missing_right and stores nothing of it", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		const viewer = await api.issueIdentifiedToken("viewer");
		await draft(api, editor, WORKSPACE, "draftEntry");
		const reading = await connect(api, bearer(viewer.token));
		const viewerDoc = new Y.Doc();
		await openDocument(reading, viewerDoc, WORKSPACE);

		editDocument(reading, typedIn(viewerDoc, "Forbidden"), WORKSPACE);
		const answer = await reading.next();
		const later = await connect(api, bearer(editor));
		const laterDoc = new Y.Doc();
		await openDocument(later, laterDoc, WORKSPACE);

		expect(answer).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "missing_right",
		});
		expect(laterDoc.getText("body").toString()).toBe("");
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "realtime document refused",
				actor: { kind: "service_account", id: viewer.serviceAccountId },
				reason: "missing_right",
			}),
		);
	});

	test("refuses to open it for a member whose role lacks its read right, as missing_right", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");
		const viewer = await api.issueToken("viewer");
		await draft(api, editor, WORKSPACE, "draftPrivateEntry");
		const reading = await connect(api, bearer(viewer));

		const answer = await sendOpenDocument(reading, new Y.Doc(), WORKSPACE);

		expect(answer).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "missing_right",
		});
	});

	test("is not bound with a right that no operation of the plugin requires, and the mutation fails with 500", async () => {
		const api = await startLedgerInstance();
		const editor = await api.issueToken("editor");

		const response = await api.post(
			`/api/workspaces/${WORKSPACE}/operations/acme/ledger.draftUnguardedEntry`,
			JSON.stringify({ id: ENTRY_OBJECT.id }),
			bearer(editor),
		);

		expect(response.status).toBe(500);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				reason: "execute_threw",
				error: expect.objectContaining({ name: "UnknownCollabRightError" }),
			}),
		);
	});

	test("refuses to open the document of an object no plugin bound one to", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");
		const client = await connect(api, bearer(owner));

		const answer = await sendOpenDocument(client, new Y.Doc(), WORKSPACE);

		expect(answer).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "document_not_found",
		});
	});

	test("ends once the instance admin revokes the membership of the actor who opened it", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const editor = await api.issueIdentifiedToken("editor");
		await draft(api, editor.token, WORKSPACE, "draftEntry");
		const client = await connect(api, bearer(editor.token));
		const doc = new Y.Doc();
		await openDocument(client, doc, WORKSPACE);

		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: editor.serviceAccountId },
		});
		const ending = await client.next();
		editDocument(client, typedIn(doc, "Late"), WORKSPACE);

		expect(ending).toEqual({
			type: "document_ended",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "access_revoked",
		});
		expect(await client.next()).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: ENTRY_OBJECT,
			reason: "document_not_open",
		});
	});
});

describe("the presence an operation reads through ctx.realtime", () => {
	test.each([
		["query", "acme/ledger.readPresence"],
		["mutation", "acme/ledger.notePresence"],
	])(
		"lists every client in the object with cursor and selection to a %s",
		async (_kind, operation) => {
			const api = await startLedgerInstance();
			const owner = await api.issueIdentifiedToken("owner");
			const viewer = await api.issueIdentifiedToken("viewer");
			const first = await connect(api, bearer(owner.token));
			const second = await connect(api, bearer(viewer.token));
			await first.enter(WORKSPACE, ENTRY_OBJECT, {
				cursor: { line: 1, column: 2 },
				selection: { start: 2, end: 2 },
			});
			await second.enter(WORKSPACE, ENTRY_OBJECT, {
				cursor: { line: 4, column: 1 },
				selection: { start: 10, end: 15 },
			});

			const response = await call(api, owner.token, operation, {
				object: ENTRY_OBJECT,
			});

			expect(await response.json()).toEqual({
				present: [
					{
						actor: { kind: "service_account", id: owner.serviceAccountId },
						cursor: { line: 1, column: 2 },
						selection: { start: 2, end: 2 },
					},
					{
						actor: { kind: "service_account", id: viewer.serviceAccountId },
						cursor: { line: 4, column: 1 },
						selection: { start: 10, end: 15 },
					},
				],
			});
		},
	);

	test("lists nobody for the same object in another workspace", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		await createOtherWorkspace(api);
		await grantMembership(api.database.sql, {
			workspace: OTHER_WORKSPACE,
			actor: { kind: "service_account", id: owner.serviceAccountId },
			role: roleName("owner"),
			createdAt: NOW,
		});
		const client = await connect(api, bearer(owner.token));
		await client.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 1, selection: 1 });

		const response = await api.post(
			`/api/workspaces/${OTHER_WORKSPACE}/operations/acme/ledger.readPresence`,
			JSON.stringify({ object: ENTRY_OBJECT }),
			bearer(owner.token),
		);

		expect(await response.json()).toEqual({ present: [] });
	});

	test.each([
		[
			"it leaves the object",
			(client: RealtimeClient) => client.leave(WORKSPACE, ENTRY_OBJECT),
		],
		["it closes its socket", (client: RealtimeClient) => client.close()],
	])("no longer lists a client after %s", async (_exit, exit) => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const observer = await connect(api, bearer(owner.token));
		const exiting = await connect(api, bearer(viewer.token));
		await observer.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 0, selection: 0 });
		await exiting.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 1, selection: 1 });
		await observer.next();
		exit(exiting);
		await observer.next();

		const response = await call(api, owner.token, "acme/ledger.readPresence", {
			object: ENTRY_OBJECT,
		});

		expect(await response.json()).toEqual({
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 0,
					selection: 0,
				},
			],
		});
	});

	test("no longer lists a client after the instance admin revokes its membership", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();
		const owner = await api.issueIdentifiedToken("owner");
		const viewer = await api.issueIdentifiedToken("viewer");
		const observer = await connect(api, bearer(owner.token));
		const revoked = await connect(api, bearer(viewer.token));
		await observer.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 0, selection: 0 });
		await revoked.enter(WORKSPACE, ENTRY_OBJECT, { cursor: 1, selection: 1 });
		await observer.next();
		await call(api, admin.token, "core.revokeMembership", {
			actor: { kind: "service_account", id: viewer.serviceAccountId },
		});
		await observer.next();

		const response = await call(api, owner.token, "acme/ledger.readPresence", {
			object: ENTRY_OBJECT,
		});

		expect(await response.json()).toEqual({
			present: [
				{
					actor: { kind: "service_account", id: owner.serviceAccountId },
					cursor: 0,
					selection: 0,
				},
			],
		});
	});

	test("stores nothing of the presence a query reads in Postgres", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueIdentifiedToken("owner");
		const client = await connect(api, bearer(owner.token));
		await client.enter(WORKSPACE, ENTRY_OBJECT, {
			cursor: { offset: 3 },
			selection: { start: 3, end: 7 },
		});
		const before = await contentsOfEveryTable(api);

		const response = await call(api, owner.token, "acme/ledger.readPresence", {
			object: ENTRY_OBJECT,
		});

		expect(response.status).toBe(200);
		expect(await contentsOfEveryTable(api)).toEqual(before);
	});

	test("fails the operation for an object clients may not enter", async () => {
		const api = await startLedgerInstance();
		const owner = await api.issueToken("owner");

		const response = await call(api, owner, "acme/ledger.readPresence", {
			object: { plugin: "acme/ledger", type: "Entry", id: "" },
		});

		expect(await response.json()).toEqual(
			expect.objectContaining({ status: 500, code: "internal_error" }),
		);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				error: expect.objectContaining({
					name: "InvalidPresenceObjectError",
				}),
			}),
		);
	});
});
