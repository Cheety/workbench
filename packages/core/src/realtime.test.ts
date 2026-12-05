import { afterEach, describe, expect, test } from "bun:test";
import { defineOperation, definePlugin, OperationError } from "@workbench/sdk";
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

const OTHER_WORKSPACE = "00000000-0000-4000-8000-00000000bbbb";

const ENTRIES_CHANNEL = "acme/ledger.entries";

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

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/ledger" },
			rights: [
				{ name: "acme/ledger.entry.add", defaultRoles: ["owner", "editor"] },
			],
			operations: [addEntry, rejectEntry, readEntries],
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
		actor: { kind: "user", id: user.id },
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
