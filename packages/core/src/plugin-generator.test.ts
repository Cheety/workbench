import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import {
	createPluginPackage,
	type PluginPackageRequest,
} from "./plugin-generator.ts";
import {
	type OperationHarness,
	pluginPackageAt,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const SDK_PACKAGE = join(import.meta.dir, "..", "..", "sdk");

const temporaryDirectories: string[] = [];

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
	for (const directory of temporaryDirectories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

async function packagesDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-generator-"));
	temporaryDirectories.push(directory);
	await mkdir(join(directory, "node_modules", "@workbench"), {
		recursive: true,
	});
	await symlink(
		SDK_PACKAGE,
		join(directory, "node_modules", "@workbench", "sdk"),
	);
	return directory;
}

async function createdPluginPackage(request: PluginPackageRequest) {
	const creation = await createPluginPackage(request);
	if (creation.kind === "refused")
		throw new Error(
			`expected the plugin package to be created, not refused: ${creation.problem}`,
		);
	return creation;
}

async function filesIn(directory: string): Promise<readonly string[]> {
	return (await readdir(directory, { recursive: true })).sort();
}

describe("generating a plugin package", () => {
	test("creates a package that the kernel discovers and starts", async () => {
		const packages = await packagesDirectory();

		const created = await createdPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		harness = await startOperationHarness({
			plugins: [await pluginPackageAt(created.directory)],
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "plugin activated",
				plugin: "acme/time-tracking",
			}),
		);
	});

	test("names the package after the plugin and declares entry, migrations, client part, catalog and contract", async () => {
		const packages = await packagesDirectory();

		const created = await createdPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		expect(created).toEqual({
			kind: "created",
			directory: join(packages, "plugin-acme--time-tracking"),
			packageName: "@acme/plugin-time-tracking",
		});
		expect(
			await Bun.file(join(created.directory, "package.json")).json(),
		).toMatchObject({
			name: "@acme/plugin-time-tracking",
			exports: { "./contract": "./src/contract/index.ts" },
			workbench: {
				plugin: {
					name: "acme/time-tracking",
					entry: "./src/plugin.ts",
					migrations: "./migrations",
					client: "./src/client/index.tsx",
					catalog: "./src/client/catalog.ts",
				},
			},
		});
		expect(await filesIn(created.directory)).toEqual([
			"migrations",
			"migrations/.gitkeep",
			"package.json",
			"src",
			"src/client",
			"src/client/catalog.ts",
			"src/client/index.tsx",
			"src/client/messages",
			"src/client/messages/de.json",
			"src/client/messages/en.json",
			"src/contract",
			"src/contract/index.ts",
			"src/plugin.test.ts",
			"src/plugin.ts",
		]);
	});

	test("titles the view of the client part after the plugin", async () => {
		const packages = await packagesDirectory();

		const created = await createdPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		expect(
			await Bun.file(
				join(created.directory, "src", "client", "messages", "en.json"),
			).json(),
		).toEqual({ viewTitle: "Time tracking" });
	});

	test.each([
		["acme/time-tracking", 'export const PLUGIN_ID = "acme/time-tracking";\n'],
		[
			`acme/t${"x".repeat(46)}`,
			`export const PLUGIN_ID = "acme/t${"x".repeat(46)}";\n`,
		],
		[
			`acme/t${"x".repeat(47)}`,
			`export const PLUGIN_ID =\n\t"acme/t${"x".repeat(47)}";\n`,
		],
	])(
		"writes the contract of %s as Biome formats it",
		async (pluginId, contract) => {
			const packages = await packagesDirectory();

			const created = await createdPluginPackage({
				packagesDirectory: packages,
				pluginId,
			});

			expect(
				await Bun.file(
					join(created.directory, "src", "contract", "index.ts"),
				).text(),
			).toBe(contract);
		},
	);

	test.each([
		["with other characters", "acme/Time_Tracking"],
		["without a publisher", "time-tracking"],
		["too long for its schema", `acme/${"t".repeat(51)}`],
	])("rejects a name %s and writes nothing", async (_, pluginId) => {
		const packages = await packagesDirectory();

		const creation = await createPluginPackage({
			packagesDirectory: packages,
			pluginId,
		});

		expect(creation).toMatchObject({
			kind: "refused",
			reason: "invalid_plugin_id",
		});
		expect(await readdir(packages)).toEqual(["node_modules"]);
	});

	test("refuses the publisher workbench, reserved for the built-in plugins, and writes nothing", async () => {
		const packages = await packagesDirectory();

		const creation = await createPluginPackage({
			packagesDirectory: packages,
			pluginId: "workbench/time-tracking",
		});

		expect(creation).toEqual({
			kind: "refused",
			reason: "reserved_publisher",
			problem:
				'the publisher "workbench" of the plugin "workbench/time-tracking" is reserved for the built-in plugins',
		});
		expect(await readdir(packages)).toEqual(["node_modules"]);
	});
});

describe("generating over an existing package", () => {
	test("creates the package of a plugin whose name another publisher's plugin has", async () => {
		const packages = await packagesDirectory();
		await createPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		const created = await createdPluginPackage({
			packagesDirectory: packages,
			pluginId: "other/time-tracking",
		});

		expect(created).toEqual({
			kind: "created",
			directory: join(packages, "plugin-other--time-tracking"),
			packageName: "@other/plugin-time-tracking",
		});
	});

	test("leaves an existing package directory untouched", async () => {
		const packages = await packagesDirectory();
		const existing = join(
			packages,
			"plugin-acme--time-tracking",
			"package.json",
		);
		await Bun.write(existing, '{"name":"mine"}');

		const creation = await createPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		expect(creation).toMatchObject({
			kind: "refused",
			reason: "package_exists",
		});
		expect(await filesIn(join(packages, "plugin-acme--time-tracking"))).toEqual(
			["package.json"],
		);
		expect(await Bun.file(existing).text()).toBe('{"name":"mine"}');
	});

	test("refuses a plugin name another package already declares", async () => {
		const packages = await packagesDirectory();
		await Bun.write(
			join(packages, "timer", "package.json"),
			JSON.stringify({
				name: "@workbench/timer",
				workbench: {
					plugin: { name: "acme/time-tracking", entry: "./src/plugin.ts" },
				},
			}),
		);

		const creation = await createPluginPackage({
			packagesDirectory: packages,
			pluginId: "acme/time-tracking",
		});

		expect(creation).toMatchObject({
			kind: "refused",
			reason: "plugin_id_taken",
		});
		const { packages: discovered } = await discoverPluginPackages(packages)();
		expect(discovered.map(({ packageName }) => packageName)).toEqual([
			"@workbench/timer",
		]);
	});
});
