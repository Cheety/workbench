import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = ["core.findLayout", "core.saveLayout"];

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

function saveLayout(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
	layout: unknown,
): Promise<unknown> {
	return harness.call({
		actor,
		workspace,
		operation: "core.saveLayout",
		input: layout,
	});
}

function findLayout(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
): Promise<unknown> {
	return harness.call({
		actor,
		workspace,
		operation: "core.findLayout",
		input: {},
	});
}

describe("the layout of a user in a workspace", () => {
	test("finds no layout before the user saved one", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		expect(await findLayout(harness, ALICE, workspace)).toEqual({
			ok: true,
			output: { layout: null },
		});
	});

	test("finds the layout the user saved last, even as a viewer", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);
		await saveLayout(harness, ALICE, workspace, EMPTY_LAYOUT);
		await saveLayout(harness, ALICE, workspace, SPLIT_LAYOUT);

		expect(await findLayout(harness, ALICE, workspace)).toEqual({
			ok: true,
			output: { layout: SPLIT_LAYOUT },
		});
	});

	test("keeps a layout of its own for each workspace", async () => {
		const harness = await startInstance();
		const accounts = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		const travel = await harness.createWorkspace("Travel", [
			{ actor: ALICE, role: "editor" },
		]);
		await saveLayout(harness, ALICE, accounts, SPLIT_LAYOUT);

		expect(await findLayout(harness, ALICE, travel)).toEqual({
			ok: true,
			output: { layout: null },
		});
	});

	test("never shows a user the layout another member saved", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "owner" },
		]);
		await saveLayout(harness, BOB, workspace, SPLIT_LAYOUT);

		expect(await findLayout(harness, ALICE, workspace)).toEqual({
			ok: true,
			output: { layout: null },
		});
	});

	test("leaves the layout of another member as it is when a user saves", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "owner" },
		]);
		await saveLayout(harness, BOB, workspace, SPLIT_LAYOUT);

		await saveLayout(harness, ALICE, workspace, EMPTY_LAYOUT);

		expect(await findLayout(harness, BOB, workspace)).toEqual({
			ok: true,
			output: { layout: SPLIT_LAYOUT },
		});
	});

	test.each([
		["find", "core.findLayout", {}],
		["save", "core.saveLayout", SPLIT_LAYOUT],
	])(
		"refuses to %s a layout in a workspace the actor is no member of, as if it did not exist",
		async (_verb, operation, input) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: BOB, role: "owner" },
			]);

			const result = await harness.call({
				actor: ALICE,
				workspace,
				operation,
				input,
			});

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "workspace_not_found" },
			});
		},
	);

	test("refuses a layout larger than 256 KiB", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const result = await saveLayout(harness, ALICE, workspace, {
			layoutPlugin: "workbench/default-layout",
			regions: { main: "x".repeat(256 * 1024) },
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
	});

	test("refuses a layout plugin that is no plugin name", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const result = await saveLayout(harness, ALICE, workspace, {
			layoutPlugin: "Not A Plugin",
			regions: {},
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
	});
});
