import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Actor, OverrideKind } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { LocaleProvider } from "@workbench/ui";
import type { ComponentType } from "react";
import { renderToReadableStream } from "react-dom/server";
import type { ClientPlugins } from "./client/client-plugins.ts";
import { listedOverridesOf, loadShellPlugins } from "./client/overrides.ts";
import { activePluginsOf, chunksOf } from "./testing/client-parts.ts";
import {
	type OperationHarness,
	type PluginPackage,
	pluginPackageAt,
	startOperationHarness,
} from "./testing/operation-harness.ts";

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

const TEST_PLUGINS = join(import.meta.dir, "testing", "plugins");

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(): Promise<{
	readonly harness: OperationHarness;
	readonly packages: readonly PluginPackage[];
}> {
	const packages = await Promise.all([
		pluginPackageAt(join(TEST_PLUGINS, "documents")),
		pluginPackageAt(join(TEST_PLUGINS, "gallery")),
	]);
	const harness = await startOperationHarness({
		plugins: packages,
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return { harness, packages };
}

async function approve(
	harness: OperationHarness,
	kind: OverrideKind,
	target: string,
): Promise<void> {
	const approved = await harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.approveOverride",
		input: { plugin: "acme/gallery", kind, target },
	});
	if (!approved.ok)
		throw new Error(`the approval failed with ${approved.failure.code}`);
}

async function shellPluginsOf(
	harness: OperationHarness,
	packages: readonly PluginPackage[],
	actor: Actor,
): Promise<ClientPlugins> {
	return loadShellPlugins(
		{
			activePlugins: () => activePluginsOf(packages),
			overrides: async () => {
				const listed = await harness.call({
					actor,
					workspace: null,
					operation: "core.listOverrides",
					input: {},
				});
				if (!listed.ok)
					throw new Error(
						`listing the overrides failed with ${listed.failure.code}`,
					);
				return listedOverridesOf(listed.output);
			},
		},
		chunksOf(packages),
		"en",
	);
}

async function markupOf(View: ComponentType | undefined): Promise<string> {
	if (View === undefined) return "";
	const stream = await renderToReadableStream(
		<LocaleProvider locale="en">
			<View />
		</LocaleProvider>,
	);
	await stream.allReady;
	return new Response(stream).text();
}

async function shownUnder(plugins: ClientPlugins) {
	const view = plugins.views.find(({ id }) => id === "acme/documents.list");
	const command = plugins.commands.find(
		({ id }) => id === "acme/documents.createDocument",
	);
	const opened: string[] = [];
	if (command?.action.kind === "client")
		await command.action.run({ openView: (viewId) => opened.push(viewId) });
	return {
		view: { title: view?.title, markup: await markupOf(view?.component) },
		command: { title: command?.title, opened },
	};
}

describe("the shell of a plugin whose view and command another plugin overrides", () => {
	test("shows every user the view and command of the plugin itself before the approval", async () => {
		const { harness, packages } = await startInstance();

		const seen = await Promise.all(
			[ALICE, BOB].map(async (actor) =>
				shownUnder(await shellPluginsOf(harness, packages, actor)),
			),
		);

		const original = {
			view: {
				title: "Documents",
				markup: expect.stringContaining("The documents"),
			},
			command: { title: "Create a document", opened: ["acme/documents.list"] },
		};
		expect(seen).toEqual([original, original]);
	});

	test("shows every user the replacing view and command once the instance admin approves them", async () => {
		const { harness, packages } = await startInstance();
		await approve(harness, "view", "acme/documents.list");
		await approve(harness, "command", "acme/documents.createDocument");

		const seen = await Promise.all(
			[ALICE, BOB].map(async (actor) =>
				shownUnder(await shellPluginsOf(harness, packages, actor)),
			),
		);

		const replaced = {
			view: { title: "Tiles", markup: expect.stringContaining("The tiles") },
			command: { title: "Create a tile", opened: ["acme/gallery.tiles"] },
		};
		expect(seen).toEqual([replaced, replaced]);
	});
});
