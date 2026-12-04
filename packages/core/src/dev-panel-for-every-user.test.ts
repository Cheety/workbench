import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Actor } from "@workbench/sdk";
import type { ClientPluginLoaders } from "./client/client-plugins.ts";
import { type DevPanelPlugin, devPanelOf } from "./client/dev-panel.ts";
import { listedOverridesOf, loadShellPlugins } from "./client/overrides.ts";
import { listedRegistrationsOf } from "./client/registrations-api.ts";
import {
	type OperationHarness,
	type PluginPackage,
	pluginPackageAt,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ALICE: Actor = {
	kind: "user",
	id: "00000000-0000-4000-9000-00000000a11c",
};

const TEST_PLUGINS = join(import.meta.dir, "testing", "plugins");

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function devPanelSeenBy(
	actor: Actor,
): Promise<readonly DevPanelPlugin[]> {
	const packages = await Promise.all([
		pluginPackageAt(join(TEST_PLUGINS, "documents")),
		pluginPackageAt(join(TEST_PLUGINS, "gallery")),
	]);
	const harness = await startOperationHarness({ plugins: packages });
	harnesses.push(harness);
	await harness.createUser({ id: actor.id, name: "alice" });
	const call = async (operation: string): Promise<unknown> => {
		const called = await harness.call({
			actor,
			workspace: null,
			operation,
			input: {},
		});
		if (!called.ok)
			throw new Error(`${operation} failed with ${called.failure.code}`);
		return called.output;
	};
	const overrides = listedOverridesOf(await call("core.listOverrides"));
	const plugins = await loadShellPlugins(
		{
			activePlugins: async () => packages.map(({ pluginId }) => pluginId),
			overrides: async () => overrides,
		},
		clientLoadersOf(packages),
		"en",
	);
	return devPanelOf(
		listedRegistrationsOf(await call("core.listPluginRegistrations")),
		plugins,
		overrides,
	);
}

function clientLoadersOf(
	packages: readonly PluginPackage[],
): ClientPluginLoaders {
	return Object.fromEntries(
		packages.flatMap(({ pluginId, clientEntry }) =>
			clientEntry === undefined ? [] : [[pluginId, () => import(clientEntry)]],
		),
	);
}

describe("the dev panel of a user", () => {
	test("lists the views, commands, operations, extension points, events and overrides of the active plugins by plugin", async () => {
		const panel = await devPanelSeenBy(ALICE);

		expect(panel).toEqual([
			{
				plugin: "acme/documents",
				views: [{ name: "acme/documents.list", title: "Documents" }],
				commands: [
					{ name: "acme/documents.createDocument", title: "Create a document" },
				],
				operations: [],
				extensionPoints: [
					{
						name: "acme/documents.templates",
						contributions: [{ plugin: "acme/gallery" }],
					},
				],
				events: [{ name: "acme/documents.DocumentCreated", version: 1 }],
				subscriptions: [],
				overrides: [],
			},
			{
				plugin: "acme/gallery",
				views: [{ name: "acme/gallery.tiles", title: "Tiles" }],
				commands: [{ name: "acme/gallery.createTile", title: "Create a tile" }],
				operations: [],
				extensionPoints: [],
				events: [],
				subscriptions: [],
				overrides: [
					{
						kind: "command",
						target: "acme/documents.createDocument",
						replacement: "createTile",
						isApproved: false,
					},
					{
						kind: "view",
						target: "acme/documents.list",
						replacement: "tiles",
						isApproved: false,
					},
				],
			},
		]);
	});
});
