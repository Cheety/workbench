import { afterEach, describe, expect, test } from "bun:test";
import { type Actor, defineOperation, definePlugin } from "@workbench/sdk";
import { z } from "zod";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ADMIN: Actor = { kind: "service_account", id: "admin" };

const ALICE: Actor = {
	kind: "user",
	id: "00000000-0000-4000-9000-00000000a11c",
};

const DELETED_AT = new Date("2026-11-26T08:00:00.000Z");

const LAST_RESTORABLE_AT = new Date("2026-12-26T07:59:59.999Z");

const TRASH_PERIOD_ENDED_AT = new Date("2026-12-26T08:00:00.000Z");

const readEntries = defineOperation({
	name: "readEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ read: z.boolean() }),
	execute: async () => ({ read: true }),
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/ledger" },
			rights: [
				{
					name: "acme/ledger.entry.read",
					defaultRoles: ["owner", "editor", "viewer"],
				},
			],
			operations: [readEntries],
		}),
};

type Clock = { now: Date };

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startLedger(clock: Clock): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [ledger],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

function deleteWorkspace(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.deleteWorkspace",
		input: { workspace },
	});
}

function restoreWorkspace(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.restoreWorkspace",
		input: { workspace },
	});
}

function instanceAuditOf(harness: OperationHarness) {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.listInstanceAuditEntries",
		input: { limit: 100, cursor: null },
	});
}

function listWorkspacesOf(harness: OperationHarness, actor: Actor) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.listWorkspaces",
		input: { limit: 100, cursor: null },
	});
}

function readEntriesIn(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace,
		operation: "acme/ledger.readEntries",
		input: {},
	});
}

describe("deleting a workspace", () => {
	test("hides it at once from its members, as if it did not exist", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		await deleteWorkspace(harness, ADMIN, workspace);

		expect(await listWorkspacesOf(harness, ALICE)).toEqual({
			ok: true,
			output: { workspaces: [], nextCursor: null },
		});
		expect(await readEntriesIn(harness, ALICE, workspace)).toMatchObject({
			ok: false,
			failure: { code: "workspace_not_found", kind: "not_found" },
		});
	});

	test("hides it from the instance admin as well, who can no longer grant a membership in it", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		const granted = await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: ALICE, role: "viewer" },
		});

		expect(granted).toMatchObject({
			ok: false,
			failure: { code: "workspace_not_found", kind: "not_found" },
		});
	});

	test("answers when the deleted workspace can be restored until", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		const deleted = await deleteWorkspace(harness, ADMIN, workspace);

		expect(deleted).toEqual({
			ok: true,
			output: {
				id: workspace,
				name: "Accounts",
				deletedAt: "2026-11-26T08:00:00.000Z",
				restorableUntil: "2026-12-26T08:00:00.000Z",
			},
		});
	});

	test("keeps the time of the first deletion when the workspace is deleted again", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = new Date("2026-11-27T08:00:00.000Z");

		const again = await deleteWorkspace(harness, ADMIN, workspace);

		expect(again).toMatchObject({
			ok: true,
			output: { deletedAt: "2026-11-26T08:00:00.000Z" },
		});
	});

	test("rejects a workspace that does not exist", async () => {
		const harness = await startLedger({ now: DELETED_AT });

		const deleted = await deleteWorkspace(
			harness,
			ADMIN,
			"00000000-0000-4000-9000-0000000000ff",
		);

		expect(deleted).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
	});

	test("is refused to an owner of the workspace who is no instance admin, and the workspace stays visible", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const deleted = await deleteWorkspace(harness, ALICE, workspace);

		expect(deleted).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [{ id: workspace }] },
		});
	});

	test("leaves an audit entry naming the instance admin and the workspace", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		await deleteWorkspace(harness, ADMIN, workspace);

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: ADMIN,
						operation: "core.deleteWorkspace",
						result: "succeeded",
						workspace,
					},
				],
			},
		});
	});

	test("lets no invitation into it be created", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		const invited = await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.createInvitation",
			input: { workspace, role: "viewer", validDays: 7 },
		});

		expect(invited).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
	});
});

describe("restoring a deleted workspace", () => {
	test("shows it to its members again, with their roles, until the last moment of the trash period", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = LAST_RESTORABLE_AT;

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toEqual({
			ok: true,
			output: { id: workspace, name: "Accounts" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toEqual({
			ok: true,
			output: {
				workspaces: [{ id: workspace, name: "Accounts", role: "editor" }],
				nextCursor: null,
			},
		});
		expect(await readEntriesIn(harness, ALICE, workspace)).toEqual({
			ok: true,
			output: { read: true },
		});
	});

	test("is no longer possible once the trash period has ended", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = TRASH_PERIOD_ENDED_AT;

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [] },
		});
	});

	test("answers a workspace that was never deleted as it is", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toEqual({
			ok: true,
			output: { id: workspace, name: "Accounts" },
		});
	});

	test("is refused to an actor who is no instance admin", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);

		const restored = await restoreWorkspace(harness, ALICE, workspace);

		expect(restored).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [] },
		});
	});

	test("leaves an audit entry naming the instance admin and the workspace", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		await restoreWorkspace(harness, ADMIN, workspace);

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: ADMIN,
						operation: "core.restoreWorkspace",
						result: "succeeded",
						workspace,
					},
					{ operation: "core.deleteWorkspace", workspace },
				],
			},
		});
	});
});
