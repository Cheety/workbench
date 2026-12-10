import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import type { OperationResult } from "./operation-call.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = [
	"core.publishLayout",
	"core.listWorkspaceLayouts",
	"core.getWorkspaceLayout",
	"core.adoptWorkspaceLayout",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const SPLIT_LAYOUT = {
	layoutPlugin: "workbench/default-layout",
	regions: {
		main: {
			panels: {
				"workbench/reference.main": { id: "workbench/reference.main" },
			},
		},
	},
};

const EMPTY_LAYOUT = { layoutPlugin: "workbench/default-layout", regions: {} };

const REARRANGED_LAYOUT = {
	layoutPlugin: "acme/board-layout",
	regions: {
		main: {
			panels: {
				"workbench/reference.other": { id: "workbench/reference.other" },
			},
		},
		sidebar: {
			panels: {
				"workbench/reference.main": { id: "workbench/reference.main" },
			},
		},
	},
};

function openedOutput(id: string, name: string): OperationResult {
	return {
		ok: true,
		output: {
			id,
			name,
			publishedAt: "2026-11-26T08:00:00.000Z",
			...SPLIT_LAYOUT,
		},
	};
}

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

async function publishLayout(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
	name: string,
): Promise<string> {
	const result = await harness.call({
		actor,
		workspace,
		operation: "core.publishLayout",
		input: {
			name,
			...SPLIT_LAYOUT,
		},
	});
	if (!result.ok) throw new Error(`publishing failed: ${result.failure.code}`);
	return z.object({ id: z.string() }).parse(result.output).id;
}

describe("publishing a layout as a workspace layout", () => {
	test("shows the published layout to every member of the workspace", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
			{ actor: BOB, role: "viewer" },
		]);

		const published = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.publishLayout",
			input: { name: "Review", ...SPLIT_LAYOUT },
		});

		expect(published).toMatchObject({
			ok: true,
			output: { name: "Review", layoutPlugin: "workbench/default-layout" },
		});
		expect(
			await harness.call({
				actor: BOB,
				workspace,
				operation: "core.listWorkspaceLayouts",
				input: {
					limit: 10,
					cursor: null,
				},
			}),
		).toEqual({
			ok: true,
			output: {
				workspaceLayouts: [
					{
						id: expect.any(String),
						name: "Review",
						layoutPlugin: "workbench/default-layout",
						publishedAt: "2026-11-26T08:00:00.000Z",
					},
				],
				nextCursor: null,
			},
		});
	});

	test("refuses a viewer, whose role lacks the right to publish, and publishes nothing", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		const refused = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.publishLayout",
			input: {
				name: "Review",
				...SPLIT_LAYOUT,
			},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "missing_right" },
		});
		expect(
			await harness.call({
				actor: ALICE,
				workspace,
				operation: "core.listWorkspaceLayouts",
				input: {
					limit: 10,
					cursor: null,
				},
			}),
		).toEqual({ ok: true, output: { workspaceLayouts: [], nextCursor: null } });
	});

	test("lists only the workspace layouts of the workspace, the newest first", async () => {
		const harness = await startInstance();
		const accounts = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const travel = await harness.createWorkspace("Travel", [
			{ actor: ALICE, role: "owner" },
		]);
		await publishLayout(harness, ALICE, accounts, "First");
		await publishLayout(harness, ALICE, travel, "Elsewhere");
		await publishLayout(harness, ALICE, accounts, "Second");

		const listed = await harness.call({
			actor: ALICE,
			workspace: accounts,
			operation: "core.listWorkspaceLayouts",
			input: { limit: 10, cursor: null },
		});

		expect(listed).toMatchObject({
			ok: true,
			output: {
				workspaceLayouts: [{ name: "Second" }, { name: "First" }],
				nextCursor: null,
			},
		});
	});

	test("refuses a name that is empty after trimming", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.publishLayout",
			input: {
				name: "   ",
				...EMPTY_LAYOUT,
			},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
	});

	test("leaves the workspace layout as it is when the publisher changes the own layout", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.saveLayout",
			input: SPLIT_LAYOUT,
		});
		const id = await publishLayout(harness, ALICE, workspace, "Review");

		await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.saveLayout",
			input: REARRANGED_LAYOUT,
		});

		expect(
			await harness.call({
				actor: ALICE,
				workspace,
				operation: "core.getWorkspaceLayout",
				input: {
					workspaceLayout: id,
				},
			}),
		).toEqual(openedOutput(id, "Review"));
	});
});

const UNKNOWN_WORKSPACE_LAYOUT = "00000000-0000-4000-8000-0000000000ff";

describe("opening a workspace layout", () => {
	test("gives a member the published layout", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
			{ actor: BOB, role: "viewer" },
		]);
		const id = await publishLayout(harness, ALICE, workspace, "Review");

		const opened = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.getWorkspaceLayout",
			input: { workspaceLayout: id },
		});

		expect(opened).toEqual({
			ok: true,
			output: {
				id,
				name: "Review",
				publishedAt: "2026-11-26T08:00:00.000Z",
				...SPLIT_LAYOUT,
			},
		});
	});

	test("answers an actor who is no member exactly as if the workspace layout did not exist", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const id = await publishLayout(harness, ALICE, workspace, "Review");
		const missing = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.getWorkspaceLayout",
			input: { workspaceLayout: UNKNOWN_WORKSPACE_LAYOUT },
		});

		const opened = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.getWorkspaceLayout",
			input: { workspaceLayout: id },
		});

		expect(opened).toEqual(missing);
		expect(opened).toMatchObject({
			ok: false,
			failure: { kind: "not_found" },
		});
	});

	test("answers a member who names a workspace layout of another workspace exactly as if it did not exist", async () => {
		const harness = await startInstance();
		const accounts = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const travel = await harness.createWorkspace("Travel", [
			{ actor: BOB, role: "owner" },
		]);
		const id = await publishLayout(harness, ALICE, accounts, "Review");
		const missing = await harness.call({
			actor: BOB,
			workspace: travel,
			operation: "core.getWorkspaceLayout",
			input: {
				workspaceLayout: UNKNOWN_WORKSPACE_LAYOUT,
			},
		});

		const opened = await harness.call({
			actor: BOB,
			workspace: travel,
			operation: "core.getWorkspaceLayout",
			input: {
				workspaceLayout: id,
			},
		});

		expect(opened).toEqual(missing);
		expect(opened).toMatchObject({
			ok: false,
			failure: { kind: "not_found" },
		});
	});
});

describe("adopting a workspace layout as a copy", () => {
	test("makes a copy of the workspace layout the layout of the member, even of a viewer", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
			{ actor: BOB, role: "viewer" },
		]);
		const id = await publishLayout(harness, ALICE, workspace, "Review");

		await harness.call({
			actor: BOB,
			workspace,
			operation: "core.adoptWorkspaceLayout",
			input: {
				workspaceLayout: id,
			},
		});

		expect(
			await harness.call({
				actor: BOB,
				workspace,
				operation: "core.findLayout",
				input: {},
			}),
		).toEqual({
			ok: true,
			output: { layout: SPLIT_LAYOUT },
		});
	});

	test("leaves the workspace layout as it is when the member changes the copy", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
			{ actor: BOB, role: "editor" },
		]);
		const id = await publishLayout(harness, ALICE, workspace, "Review");
		await harness.call({
			actor: BOB,
			workspace,
			operation: "core.adoptWorkspaceLayout",
			input: {
				workspaceLayout: id,
			},
		});

		await harness.call({
			actor: BOB,
			workspace,
			operation: "core.saveLayout",
			input: REARRANGED_LAYOUT,
		});

		expect([
			await harness.call({
				actor: ALICE,
				workspace,
				operation: "core.getWorkspaceLayout",
				input: {
					workspaceLayout: id,
				},
			}),
			await harness.call({
				actor: BOB,
				workspace,
				operation: "core.findLayout",
				input: {},
			}),
		]).toEqual([
			openedOutput(id, "Review"),
			{ ok: true, output: { layout: REARRANGED_LAYOUT } },
		]);
	});

	test("answers an actor who is no member exactly as if the workspace layout did not exist", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const id = await publishLayout(harness, ALICE, workspace, "Review");
		const missing = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.adoptWorkspaceLayout",
			input: { workspaceLayout: UNKNOWN_WORKSPACE_LAYOUT },
		});

		const adopted = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.adoptWorkspaceLayout",
			input: { workspaceLayout: id },
		});

		expect(adopted).toEqual(missing);
		expect(adopted).toMatchObject({ ok: false });
	});

	test("refuses a workspace layout of another workspace as if it did not exist and keeps the layout of the member", async () => {
		const harness = await startInstance();
		const accounts = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const travel = await harness.createWorkspace("Travel", [
			{ actor: BOB, role: "owner" },
		]);
		const id = await publishLayout(harness, ALICE, accounts, "Review");

		const adopted = await harness.call({
			actor: BOB,
			workspace: travel,
			operation: "core.adoptWorkspaceLayout",
			input: { workspaceLayout: id },
		});

		expect(adopted).toMatchObject({
			ok: false,
			failure: { code: "object_not_found" },
		});
		expect(
			await harness.call({
				actor: BOB,
				workspace: travel,
				operation: "core.findLayout",
				input: {},
			}),
		).toEqual({
			ok: true,
			output: { layout: null },
		});
	});
});
