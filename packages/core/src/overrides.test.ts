import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineOverride,
	definePlugin,
} from "@workbench/sdk";
import { z } from "zod";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = [
	"core.listOverrides",
	"core.approveOverride",
	"core.revokeOverride",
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

const NOTES: PluginPackage = {
	packageName: "@acme/plugin-notes",
	pluginId: "acme/notes",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({ manifest: { name: "acme/notes" } }),
};

const boardOverridesList = defineOverride({
	kind: "view",
	target: "acme/notes.list",
	replacement: "cards",
});

const boardOverridesCreate = defineOverride({
	kind: "command",
	target: "acme/notes.createNote",
	replacement: "createCard",
});

const BOARD: PluginPackage = {
	packageName: "@acme/plugin-board",
	pluginId: "acme/board",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/board" },
			overrides: [boardOverridesList, boardOverridesCreate],
		}),
};

const KANBAN: PluginPackage = {
	packageName: "@acme/plugin-kanban",
	pluginId: "acme/kanban",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/kanban" },
			overrides: [
				defineOverride({
					kind: "view",
					target: "acme/notes.list",
					replacement: "lanes",
				}),
			],
		}),
};

const LIST_OVERRIDE = {
	plugin: "acme/board",
	kind: "view",
	target: "acme/notes.list",
};

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(
	plugins: readonly PluginPackage[] = [NOTES, BOARD],
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins,
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

function call(
	harness: OperationHarness,
	actor: Actor,
	operation: string,
	input: unknown,
): Promise<OperationResult> {
	return harness.call({ actor, workspace: null, operation, input });
}

async function succeeded(result: Promise<OperationResult>): Promise<unknown> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(`the call failed with ${settled.failure.code}`);
	return settled.output;
}

const listedOverrides = z.object({
	overrides: z.array(
		z.object({
			plugin: z.string(),
			kind: z.string(),
			target: z.string(),
			replacement: z.string(),
			isApproved: z.boolean(),
		}),
	),
});

async function overridesSeenBy(
	harness: OperationHarness,
	actor: Actor,
): Promise<z.infer<typeof listedOverrides>["overrides"]> {
	return listedOverrides.parse(
		await succeeded(call(harness, actor, "core.listOverrides", {})),
	).overrides;
}

async function approvedTargets(
	harness: OperationHarness,
	actor: Actor,
): Promise<readonly string[]> {
	return (await overridesSeenBy(harness, actor))
		.filter(({ isApproved }) => isApproved)
		.map(({ plugin, kind, target }) => `${plugin} ${kind} ${target}`);
}

describe("an override a plugin declares", () => {
	test("is listed to every actor as not approved until the instance admin approves it", async () => {
		const harness = await startInstance();

		const seen = await overridesSeenBy(harness, ALICE);

		expect(seen).toEqual([
			{
				plugin: "acme/board",
				kind: "command",
				target: "acme/notes.createNote",
				replacement: "createCard",
				isApproved: false,
			},
			{
				plugin: "acme/board",
				kind: "view",
				target: "acme/notes.list",
				replacement: "cards",
				isApproved: false,
			},
		]);
	});

	test("is approved for every actor once the instance admin approves it", async () => {
		const harness = await startInstance();

		const approved = await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);

		expect(approved).toEqual({ ...LIST_OVERRIDE, isApproved: true });
		expect(await approvedTargets(harness, ALICE)).toEqual([
			"acme/board view acme/notes.list",
		]);
		expect(await approvedTargets(harness, BOB)).toEqual([
			"acme/board view acme/notes.list",
		]);
	});

	test("stays approved once when the instance admin approves it again", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);

		const again = await call(
			harness,
			ADMIN,
			"core.approveOverride",
			LIST_OVERRIDE,
		);

		expect(again).toMatchObject({ ok: true });
		expect(await approvedTargets(harness, ADMIN)).toEqual([
			"acme/board view acme/notes.list",
		]);
	});

	test("is no longer approved once the instance admin revokes it", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);

		const revoked = await succeeded(
			call(harness, ADMIN, "core.revokeOverride", LIST_OVERRIDE),
		);

		expect(revoked).toEqual({ ...LIST_OVERRIDE, isApproved: false });
		expect(await approvedTargets(harness, ALICE)).toEqual([]);
	});

	test("of a target another plugin already overrides is refused and leaves that one approved", async () => {
		const harness = await startInstance([NOTES, BOARD, KANBAN]);
		await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);

		const refused = await call(harness, ADMIN, "core.approveOverride", {
			...LIST_OVERRIDE,
			plugin: "acme/kanban",
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: {
				code: "core.override_taken",
				kind: "conflict",
				detail: expect.stringContaining('"acme/board"'),
			},
		});
		expect(await approvedTargets(harness, ADMIN)).toEqual([
			"acme/board view acme/notes.list",
		]);
	});

	test("of the target another plugin overrode is approved once the instance admin revokes that one", async () => {
		const harness = await startInstance([NOTES, BOARD, KANBAN]);
		await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);
		await succeeded(call(harness, ADMIN, "core.revokeOverride", LIST_OVERRIDE));

		await succeeded(
			call(harness, ADMIN, "core.approveOverride", {
				...LIST_OVERRIDE,
				plugin: "acme/kanban",
			}),
		);

		expect(await approvedTargets(harness, ADMIN)).toEqual([
			"acme/kanban view acme/notes.list",
		]);
	});
});

describe("approving an override", () => {
	test.each([
		["no active plugin declares", { ...LIST_OVERRIDE, plugin: "acme/kanban" }],
		[
			"its plugin declares of another kind",
			{ ...LIST_OVERRIDE, kind: "command" },
		],
		[
			"its plugin declares for another target",
			{ ...LIST_OVERRIDE, target: "acme/notes.grid" },
		],
	])("is refused for an override %s", async (_case, input) => {
		const harness = await startInstance();

		const refused = await call(harness, ADMIN, "core.approveOverride", input);

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "core.override_not_found", kind: "not_found" },
		});
		expect(await approvedTargets(harness, ADMIN)).toEqual([]);
	});

	test("is refused to an actor who is not an instance admin and approves nothing", async () => {
		const harness = await startInstance();
		await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await call(
			harness,
			ALICE,
			"core.approveOverride",
			LIST_OVERRIDE,
		);

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await approvedTargets(harness, ALICE)).toEqual([]);
	});
});

describe("revoking an override", () => {
	test("is refused to an actor who is not an instance admin and keeps it approved", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.approveOverride", LIST_OVERRIDE),
		);

		const refused = await call(
			harness,
			ALICE,
			"core.revokeOverride",
			LIST_OVERRIDE,
		);

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await approvedTargets(harness, ALICE)).toEqual([
			"acme/board view acme/notes.list",
		]);
	});

	test("succeeds for an override no active plugin declares", async () => {
		const harness = await startInstance();

		const revoked = await succeeded(
			call(harness, ADMIN, "core.revokeOverride", {
				...LIST_OVERRIDE,
				plugin: "acme/kanban",
			}),
		);

		expect(revoked).toEqual({
			...LIST_OVERRIDE,
			plugin: "acme/kanban",
			isApproved: false,
		});
	});
});

describe("the audit entry", () => {
	test.each(["core.approveOverride", "core.revokeOverride"])(
		"of %s names the plugin, kind and target of the override",
		async (operation) => {
			const harness = await startInstance();

			await succeeded(call(harness, ADMIN, operation, LIST_OVERRIDE));

			expect(
				await succeeded(
					call(harness, ADMIN, "core.listInstanceAuditEntries", {
						limit: 10,
						cursor: null,
					}),
				),
			).toMatchObject({
				entries: [
					{
						operation,
						result: "succeeded",
						override: LIST_OVERRIDE,
					},
				],
			});
		},
	);

	test("of a refused approval names the actor who tried", async () => {
		const harness = await startInstance();

		await call(harness, ALICE, "core.approveOverride", LIST_OVERRIDE);

		expect(
			await succeeded(
				call(harness, ADMIN, "core.listInstanceAuditEntries", {
					limit: 10,
					cursor: null,
				}),
			),
		).toMatchObject({
			entries: [
				{
					operation: "core.approveOverride",
					actor: ALICE,
					result: "denied",
				},
			],
		});
	});
});
