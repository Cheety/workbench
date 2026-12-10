import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeCoreImport, findCoreImports } from "./core-imports.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const CORE_AND_NOTES_PLUGIN = {
	"core/package.json": JSON.stringify({
		name: "@workbench/core",
		exports: { "./testing": "./src/testing/operation-harness.ts" },
	}),
	"core/src/kernel.ts": "export const kernel = {};",
	"plugin-notes/package.json": JSON.stringify({
		name: "@fixture/plugin-notes",
		workbench: {
			plugin: {
				name: "notes",
				entry: "./src/plugin.ts",
				client: "./src/client/index.tsx",
			},
		},
	}),
};

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries({
		...CORE_AND_NOTES_PLUGIN,
		...files,
	})) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("imports of the core in a plugin package", () => {
	test.each([
		["@workbench/core"],
		["@workbench/core/testing"],
		["@workbench/core/src/kernel.ts"],
		["../../core/src/kernel.ts"],
		["../../core"],
		["../../node_modules/@workbench/core/src/kernel.ts"],
		["/srv/workbench/node_modules/@workbench/core"],
	])("are found for %s", async (importPath) => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/plugin.ts": `import { kernel } from "${importPath}";`,
		});

		expect(await findCoreImports(packages)).toEqual([
			{ file: "plugin-notes/src/plugin.ts", importPath },
		]);
	});

	test.each([
		['import type { Kernel } from "@workbench/core";'],
		['export { kernel } from "@workbench/core";'],
		['const { kernel } = await import("@workbench/core");'],
		['const { kernel } = require("@workbench/core");'],
	])("are found in every form of an import: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/store.ts": source,
		});

		expect(await findCoreImports(packages)).toEqual([
			{ file: "plugin-notes/src/store.ts", importPath: "@workbench/core" },
		]);
	});

	test("are found in the client of a plugin", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/client/index.tsx":
				'import { sharedModules } from "@workbench/core/shared-client-modules";',
		});

		expect(await findCoreImports(packages)).toEqual([
			{
				file: "plugin-notes/src/client/index.tsx",
				importPath: "@workbench/core/shared-client-modules",
			},
		]);
	});

	test("are not found for the SDK, other packages and files of the plugin itself", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/plugin.ts": [
				'import { definePlugin } from "@workbench/sdk";',
				'import { coreOf } from "@workbench/core-extras";',
				'import { z } from "zod";',
				'import { store } from "./core/store.ts";',
			].join("\n"),
		});

		expect(await findCoreImports(packages)).toEqual([]);
	});

	test("are not looked for in tests, which run the plugin in the test harness of the core", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/operations.test.ts":
				'import { operationHarness } from "@workbench/core/testing";',
		});

		expect(await findCoreImports(packages)).toEqual([]);
	});

	test("are not looked for in packages that are no plugin", async () => {
		const packages = await packagesDirectoryWith({
			"build/package.json": JSON.stringify({ name: "@fixture/build" }),
			"build/src/cli.ts":
				'import { check } from "@workbench/core/plugin-package-check";',
		});

		expect(await findCoreImports(packages)).toEqual([]);
	});

	test("are not looked for in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/node_modules/vendor/index.js":
				'import { kernel } from "@workbench/core";',
		});

		expect(await findCoreImports(packages)).toEqual([]);
	});

	test("are sorted by file", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/store.ts": 'import "@workbench/core";',
			"plugin-notes/src/plugin.ts": 'import "@workbench/core/testing";',
		});

		expect(await findCoreImports(packages)).toEqual([
			{
				file: "plugin-notes/src/plugin.ts",
				importPath: "@workbench/core/testing",
			},
			{ file: "plugin-notes/src/store.ts", importPath: "@workbench/core" },
		]);
	});

	test("are described with their place and the way to reach the instance instead", () => {
		expect(
			describeCoreImport({
				file: "plugin-notes/src/plugin.ts",
				importPath: "@workbench/core/src/kernel.ts",
			}),
		).toBe(
			'plugin-notes/src/plugin.ts imports the core through "@workbench/core/src/kernel.ts": a plugin reaches the instance only through @workbench/sdk, which hands it everything the kernel provides; only its tests import @workbench/core/testing',
		);
	});
});

describe("the plugin packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("include the reference plugin, whose tests import the core", async () => {
		const test = "plugin-reference/src/operations.test.ts";
		const consumer = await packagesDirectoryWith({
			"plugin-notes/src/plugin.ts": await Bun.file(join(packages, test)).text(),
		});

		expect(await findCoreImports(consumer)).toEqual([
			{
				file: "plugin-notes/src/plugin.ts",
				importPath: "@workbench/core/testing",
			},
		]);
	});

	test("import the core nowhere outside their tests", async () => {
		expect((await findCoreImports(packages)).map(describeCoreImport)).toEqual(
			[],
		);
	});
});
