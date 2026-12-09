import { describe, expect, test } from "bun:test";
import { definePlugin, type PluginManifest } from "@workbench/sdk";
import { discoveredPluginsOf } from "./discovered-plugins.ts";
import type { HookTimeout } from "./hook-timeout.ts";
import { LoadFailures } from "./load-failures.ts";
import { resolvePlugins } from "./plugin-resolution.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const NEVER_EXPIRING: HookTimeout = { ms: 10_000, setTimer: () => () => {} };

const WORKBENCH_VERSION = "1.4.0";

type Offered = {
	readonly manifest: PluginManifest;
	readonly version?: string;
};

async function resolve(
	offered: readonly Offered[],
	enabledPlugins: readonly string[],
	workbenchVersion = WORKBENCH_VERSION,
) {
	const failures = new LoadFailures(recordingLogger().logger);
	const discovered = discoveredPluginsOf(
		{
			packages: offered.map(({ manifest, version }) => ({
				packageName: `@acme/plugin-${manifest.name.split("/").at(-1)}`,
				pluginId: manifest.name,
				version: version ?? "1.0.0",
				loadDefinition: async () => definePlugin({ manifest }),
			})),
			rejected: [],
		},
		[],
		NEVER_EXPIRING,
	);
	const resolution = await resolvePlugins(discovered, {
		enabledPlugins,
		workbenchVersion,
		failures,
	});
	return {
		order: resolution.activationOrder.map((plugin) => plugin.name),
		optional: Object.fromEntries(resolution.matchingOptionalDependencies),
		warnings: resolution.warnings,
		failures: failures.all
			.map(({ plugin, reason }) => ({ plugin, reason }))
			.toSorted((left, right) => left.plugin.localeCompare(right.plugin)),
	};
}

describe("the resolution of required plugins", () => {
	test("orders a required plugin before the plugin that requires it", async () => {
		const resolution = await resolve(
			[
				{
					manifest: {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					},
				},
				{ manifest: { name: "acme/notes" } },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual(["acme/notes", "acme/board"]);
		expect(resolution.failures).toEqual([]);
	});

	test("rejects a plugin whose required plugin is not marked active", async () => {
		const resolution = await resolve(
			[
				{
					manifest: {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					},
				},
				{ manifest: { name: "acme/notes" } },
			],
			["acme/board"],
		);

		expect(resolution.order).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "missing_dependency" },
		]);
	});

	test("rejects plugins that require each other", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", requires: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes", requires: { "acme/board": "*" } } },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "dependency_cycle" },
			{ plugin: "acme/notes", reason: "dependency_cycle" },
		]);
	});
});

describe("the resolution of optional dependencies", () => {
	test("orders a matching optional dependency marked active before the plugin that names it", async () => {
		const resolution = await resolve(
			[
				{
					manifest: {
						name: "acme/board",
						optional: { "acme/notes": "^1.0.0" },
					},
				},
				{ manifest: { name: "acme/notes" }, version: "1.2.0" },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual(["acme/notes", "acme/board"]);
		expect(resolution.optional).toEqual({
			"acme/board": ["acme/notes"],
			"acme/notes": [],
		});
		expect(resolution.warnings).toEqual([]);
		expect(resolution.failures).toEqual([]);
	});

	test.each([
		[
			"is not marked active",
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes" } },
			],
		],
		[
			"no plugin package provides",
			[{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } }],
		],
	])(
		"resolves a plugin without its optional dependency that %s, without a warning",
		async (_case, offered: readonly Offered[]) => {
			const resolution = await resolve(offered, ["acme/board"]);

			expect(resolution.order).toEqual(["acme/board"]);
			expect(resolution.optional).toEqual({ "acme/board": [] });
			expect(resolution.warnings).toEqual([]);
			expect(resolution.failures).toEqual([]);
		},
	);

	test("resolves a plugin as if its optional dependency in an unsuitable version were missing and warns of it", async () => {
		const resolution = await resolve(
			[
				{
					manifest: {
						name: "acme/board",
						optional: { "acme/notes": "^2.0.0" },
					},
				},
				{ manifest: { name: "acme/notes" }, version: "1.4.0" },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order.toSorted()).toEqual(["acme/board", "acme/notes"]);
		expect(resolution.optional["acme/board"]).toEqual([]);
		expect(resolution.warnings).toEqual([
			{
				plugin: "acme/board",
				reason: "optional_dependency_mismatch",
				detail: expect.stringMatching(
					/"acme\/board".*"acme\/notes".*\^2\.0\.0.*1\.4\.0/,
				),
			},
		]);
		expect(resolution.failures).toEqual([]);
	});

	test("resolves a plugin without its optional dependency that was not loaded", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes", requires: { "acme/tags": "*" } } },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual(["acme/board"]);
		expect(resolution.optional["acme/board"]).toEqual([]);
		expect(resolution.warnings).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/notes", reason: "missing_dependency" },
		]);
	});

	test("rejects plugins in a cycle through an optional dependency", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes", requires: { "acme/board": "*" } } },
				{ manifest: { name: "acme/tags" } },
			],
			["acme/board", "acme/notes", "acme/tags"],
		);

		expect(resolution.order).toEqual(["acme/tags"]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "dependency_cycle" },
			{ plugin: "acme/notes", reason: "dependency_cycle" },
		]);
	});

	test("rejects plugins in a cycle of optional dependencies only", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes", optional: { "acme/board": "*" } } },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "dependency_cycle" },
			{ plugin: "acme/notes", reason: "dependency_cycle" },
		]);
	});

	test("sees no cycle through an optional dependency in an unsuitable version, which counts as missing", async () => {
		const resolution = await resolve(
			[
				{
					manifest: {
						name: "acme/board",
						optional: { "acme/notes": "^2.0.0" },
					},
				},
				{ manifest: { name: "acme/notes", requires: { "acme/board": "*" } } },
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual(["acme/board", "acme/notes"]);
		expect(resolution.failures).toEqual([]);
	});

	test("sees no cycle through an optional dependency the workbench range rejects, which counts as missing", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{
					manifest: {
						name: "acme/notes",
						workbench: "<1.4.0",
						requires: { "acme/board": "*" },
					},
				},
			],
			["acme/board", "acme/notes"],
			"1.4.0",
		);

		expect(resolution.order).toEqual(["acme/board"]);
		expect(resolution.optional["acme/board"]).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/notes", reason: "incompatible_workbench" },
		]);
	});

	test("sees no cycle through an optional dependency whose other required plugin is missing", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{
					manifest: {
						name: "acme/notes",
						requires: { "acme/board": "*", "acme/tags": "*" },
					},
				},
			],
			["acme/board", "acme/notes"],
		);

		expect(resolution.order).toEqual(["acme/board"]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/notes", reason: "missing_dependency" },
		]);
	});

	test("sees no cycle through an optional dependency that sits in a cycle of required plugins", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", optional: { "acme/notes": "*" } } },
				{
					manifest: {
						name: "acme/notes",
						requires: { "acme/board": "*", "acme/tags": "*" },
					},
				},
				{ manifest: { name: "acme/tags", requires: { "acme/notes": "*" } } },
			],
			["acme/board", "acme/notes", "acme/tags"],
		);

		expect(resolution.order).toEqual(["acme/board"]);
		expect(resolution.optional["acme/board"]).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/notes", reason: "dependency_cycle" },
			{ plugin: "acme/tags", reason: "dependency_cycle" },
		]);
	});
});

describe("the resolution of the workbench range", () => {
	test("rejects only the plugin whose workbench range the instance version does not satisfy", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", workbench: "^2.0.0" } },
				{ manifest: { name: "acme/notes", workbench: "^1.2.0" } },
				{ manifest: { name: "acme/tags" } },
			],
			["acme/board", "acme/notes", "acme/tags"],
			"1.4.0",
		);

		expect(resolution.order).toEqual(["acme/notes", "acme/tags"]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "incompatible_workbench" },
		]);
	});

	test("rejects a plugin that requires an incompatible plugin as depending on one that was not loaded", async () => {
		const resolution = await resolve(
			[
				{ manifest: { name: "acme/board", requires: { "acme/notes": "*" } } },
				{ manifest: { name: "acme/notes", workbench: "<1.4.0" } },
			],
			["acme/board", "acme/notes"],
			"1.4.0",
		);

		expect(resolution.order).toEqual([]);
		expect(resolution.failures).toEqual([
			{ plugin: "acme/board", reason: "dependency_not_loaded" },
			{ plugin: "acme/notes", reason: "incompatible_workbench" },
		]);
	});
});
