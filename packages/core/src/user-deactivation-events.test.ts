import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineEventSubscription,
	definePlugin,
	eventSubscriptionCapability,
	type PublishedEvent,
	userDeactivated,
} from "@workbench/sdk";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-9000-00000000a001"),
};

const ALICE_ID = "00000000-0000-4000-9000-00000000a11c";

const ALICE: Actor = { kind: "user", id: actorId(ALICE_ID) };

const CAROL_ID = "00000000-0000-4000-9000-00000000ca01";

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

type Received = Pick<
	PublishedEvent<unknown>,
	"name" | "version" | "workspace" | "payload"
>;

function roster(received: Received[]): PluginPackage {
	return {
		packageName: "@workbench/plugin-roster",
		pluginId: "acme/roster",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/roster",
					capabilities: [eventSubscriptionCapability(userDeactivated)],
				},
				subscriptions: [
					defineEventSubscription({
						event: userDeactivated,
						handle: async ({ name, version, workspace, payload }) => {
							received.push({ name, version, workspace, payload });
						},
					}),
				],
			}),
	};
}

async function start(
	received: Received[],
	instanceAdmins: readonly Actor[],
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [roster(received)],
		instanceAdmins,
	});
	harnesses.push(harness);
	return harness;
}

function deactivate(harness: OperationHarness, user: string) {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.deactivateUser",
		input: { user },
	});
}

describe("the event UserDeactivated", () => {
	test("reaches a subscribing plugin after the deactivation, once in every workspace the user is a member of", async () => {
		const received: Received[] = [];
		const harness = await start(received, [ADMIN]);
		await harness.createUser({ id: ALICE_ID, name: "alice" });
		const team = await harness.createWorkspace("Team", [
			{ actor: ALICE, role: "editor" },
		]);
		const board = await harness.createWorkspace("Board", [
			{ actor: ALICE, role: "viewer" },
		]);
		await harness.createWorkspace("Elsewhere", []);

		await deactivate(harness, ALICE_ID);
		await harness.deliverEvents();

		expect(received).toHaveLength(2);
		expect(received).toContainEqual({
			name: "core.UserDeactivated",
			version: 1,
			workspace: team,
			payload: { user: ALICE_ID },
		});
		expect(received).toContainEqual({
			name: "core.UserDeactivated",
			version: 1,
			workspace: board,
			payload: { user: ALICE_ID },
		});
	});

	test("is not published again by a second deactivation", async () => {
		const received: Received[] = [];
		const harness = await start(received, [ADMIN]);
		await harness.createUser({ id: ALICE_ID, name: "alice" });
		await harness.createWorkspace("Team", [{ actor: ALICE, role: "editor" }]);
		await deactivate(harness, ALICE_ID);
		await harness.deliverEvents();

		await deactivate(harness, ALICE_ID);
		await harness.deliverEvents();

		expect(received).toHaveLength(1);
	});

	test("is not published by a refused deactivation", async () => {
		const received: Received[] = [];
		const carol: Actor = { kind: "user", id: actorId(CAROL_ID) };
		const harness = await start(received, [ADMIN, carol]);
		await harness.createUser({ id: CAROL_ID, name: "carol" });
		await harness.createWorkspace("Team", [{ actor: carol, role: "owner" }]);

		const result = await deactivate(harness, CAROL_ID);
		await harness.deliverEvents();

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.instance_admin_user" },
		});
		expect(received).toEqual([]);
	});
});
