import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidMigrationFileNameError } from "./migration-files.ts";
import { discoverPluginPackages } from "./plugin-discovery.ts";

let packagesDirectory: string;
const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-discovery-"));
	temporaryDirectories.push(directory);
	return directory;
}

async function writeNotesPlugin(root: string, entry: string): Promise<void> {
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({
			name: "@fixture/plugin-notes",
			version: "1.2.3",
			workbench: { plugin: { name: "acme/notes", entry } },
		}),
	);
	await writeFile(
		join(root, "src", "plugin.ts"),
		'export default { manifest: { name: "acme/notes" } };',
	);
}

async function writeClientNotesPlugin(
	root: string,
	declared: { readonly client?: unknown; readonly catalog?: unknown },
): Promise<void> {
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({
			name: "@fixture/plugin-notes",
			version: "1.2.3",
			workbench: {
				plugin: { name: "acme/notes", entry: "./src/plugin.ts", ...declared },
			},
		}),
	);
}

async function writeMigratingNotesPlugin(
	root: string,
	migrations: unknown,
	files: Readonly<Record<string, string>>,
): Promise<void> {
	await mkdir(join(root, "src"), { recursive: true });
	await mkdir(join(root, "migrations"), { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({
			name: "@fixture/plugin-notes",
			version: "1.2.3",
			workbench: {
				plugin: { name: "acme/notes", entry: "./src/plugin.ts", migrations },
			},
		}),
	);
	for (const [name, content] of Object.entries(files))
		await writeFile(join(root, "migrations", name), content);
}

async function writePackage(
	directory: string,
	packageJson: Record<string, unknown>,
	entrySource?: string,
): Promise<void> {
	const root = join(packagesDirectory, directory);
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "package.json"), JSON.stringify(packageJson));
	if (entrySource !== undefined)
		await writeFile(join(root, "src", "plugin.ts"), entrySource);
}

beforeAll(async () => {
	packagesDirectory = await mkdtemp(join(tmpdir(), "workbench-discovery-"));
	await writePackage(
		"plugin-notes",
		{
			name: "@fixture/plugin-notes",
			version: "1.2.3",
			workbench: { plugin: { name: "acme/notes", entry: "./src/plugin.ts" } },
		},
		'export default { manifest: { name: "acme/notes" } };',
	);
	await writePackage(
		"plugin-broken",
		{
			name: "@fixture/plugin-broken",
			version: "0.1.0",
			workbench: { plugin: { name: "acme/broken", entry: "./src/plugin.ts" } },
		},
		'throw new TypeError("broken on import");',
	);
	await writePackage("library", {
		name: "@fixture/library",
		version: "3.0.0",
	});
	await writePackage("plugin-old-style", {
		name: "@fixture/plugin-old-style",
		version: "1.0.0",
		workbench: { plugin: "./src/plugin.ts" },
	});
	await writePackage("plugin-unnamed", {
		name: "@fixture/plugin-unnamed",
		version: "1.0.0",
		workbench: { plugin: { name: "Not A Name", entry: "./src/plugin.ts" } },
	});
	await writePackage("plugin-unpublished", {
		name: "@fixture/plugin-unpublished",
		version: "1.0.0",
		workbench: { plugin: { name: "notes", entry: "./src/plugin.ts" } },
	});
	await mkdir(join(packagesDirectory, "plugin-garbled"));
	await writeFile(
		join(packagesDirectory, "plugin-garbled", "package.json"),
		'{ "name": "@fixture/plugin-garbled", ',
	);
	await mkdir(join(packagesDirectory, "not-a-package"));
	await writeFile(join(packagesDirectory, "README.md"), "not a directory");
});

afterAll(async () => {
	await rm(packagesDirectory, { recursive: true, force: true });
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

describe("plugin discovery", () => {
	test("finds the packages that declare a plugin, in a stable order", async () => {
		const { packages } = await discoverPluginPackages(packagesDirectory)();

		expect(
			packages.map(({ packageName, pluginId, version }) => ({
				packageName,
				pluginId,
				version,
			})),
		).toEqual([
			{
				packageName: "@fixture/plugin-broken",
				pluginId: "acme/broken",
				version: "0.1.0",
			},
			{
				packageName: "@fixture/plugin-notes",
				pluginId: "acme/notes",
				version: "1.2.3",
			},
		]);
	});

	test("loads the default export of the plugin entry on demand", async () => {
		const { packages } = await discoverPluginPackages(packagesDirectory)();

		const definition = await packages
			.find(({ pluginId }) => pluginId === "acme/notes")
			?.loadDefinition();

		expect(definition).toEqual({ manifest: { name: "acme/notes" } });
	});

	test("leaves a plugin entry that fails on import to the caller", async () => {
		const { packages } = await discoverPluginPackages(packagesDirectory)();

		const loading = packages
			.find(({ pluginId }) => pluginId === "acme/broken")
			?.loadDefinition();

		await expect(loading).rejects.toThrow(TypeError);
	});

	test("reports the packages whose package.json it cannot use and still finds the others", async () => {
		const { packages, unreadable } =
			await discoverPluginPackages(packagesDirectory)();

		const declaration =
			'workbench.plugin must declare the plugin ID as "name" (publisher/name, such as "workbench/reference") and the "entry" path';
		expect(unreadable).toEqual([
			{
				directory: join(packagesDirectory, "plugin-garbled"),
				problem: "package.json is not valid JSON",
			},
			{
				directory: join(packagesDirectory, "plugin-old-style"),
				problem: declaration,
			},
			{
				directory: join(packagesDirectory, "plugin-unnamed"),
				problem: declaration,
			},
			{
				directory: join(packagesDirectory, "plugin-unpublished"),
				problem: declaration,
			},
		]);
		expect(packages.map(({ pluginId }) => pluginId)).toEqual([
			"acme/broken",
			"acme/notes",
		]);
	});

	test.each([
		["is empty", () => ""],
		["names the package itself", () => "."],
		["leaves the package", () => "../outside/plugin.ts"],
		["leaves the package midway", () => "src/../../outside/plugin.ts"],
		["is absolute", (root: string) => join(root, "src", "plugin.ts")],
	])("reports a package whose plugin entry %s", async (_case, entryOf) => {
		const directory = await temporaryDirectory();
		const root = join(directory, "plugin-notes");
		await writeNotesPlugin(root, entryOf(root));
		await mkdir(join(directory, "outside"));
		await writeFile(
			join(directory, "outside", "plugin.ts"),
			'export default { manifest: { name: "acme/notes" } };',
		);

		const discovery = await discoverPluginPackages(directory)();

		expect(discovery).toEqual({
			packages: [],
			unreadable: [
				{
					directory: root,
					problem:
						'workbench.plugin "entry" must be a relative path to a file inside the package',
				},
			],
			rejected: [],
		});
	});

	test("finds and loads a plugin package that is linked into the directory", async () => {
		const directory = await temporaryDirectory();
		const elsewhere = await temporaryDirectory();
		await writeNotesPlugin(join(elsewhere, "notes"), "./src/plugin.ts");
		await symlink(join(elsewhere, "notes"), join(directory, "plugin-notes"));

		const { packages, unreadable } = await discoverPluginPackages(directory)();
		const definition = await packages[0]?.loadDefinition();

		expect(packages.map(({ pluginId }) => pluginId)).toEqual(["acme/notes"]);
		expect(unreadable).toEqual([]);
		expect(definition).toEqual({ manifest: { name: "acme/notes" } });
	});

	test("skips links that do not lead to a package", async () => {
		const directory = await temporaryDirectory();
		await writeFile(join(directory, "README.md"), "not a directory");
		await symlink(join(directory, "README.md"), join(directory, "to-a-file"));
		await symlink(join(directory, "gone"), join(directory, "to-nothing"));
		await symlink(join(directory, "to-itself"), join(directory, "to-itself"));

		const discovery = await discoverPluginPackages(directory)();

		expect(discovery).toEqual({ packages: [], unreadable: [], rejected: [] });
	});

	test("fails when the directory cannot be read", async () => {
		const discover = discoverPluginPackages(
			join(packagesDirectory, "does-not-exist"),
		);

		await expect(discover()).rejects.toMatchObject({ code: "ENOENT" });
	});

	test("reads the SQL migrations from the directory that package.json names, in the order of their names", async () => {
		const directory = await temporaryDirectory();
		await writeMigratingNotesPlugin(
			join(directory, "plugin-notes"),
			"./migrations",
			{
				"0002_add_body.sql": "ALTER TABLE notes ADD COLUMN body text;",
				"0001_create_notes.sql": "CREATE TABLE notes (id bigint);",
				"README.md": "Not a migration.",
			},
		);
		const { packages } = await discoverPluginPackages(directory)();

		const migrations = await packages[0]?.loadMigrations?.();

		expect(migrations).toEqual([
			{
				name: "0001_create_notes.sql",
				sql: "CREATE TABLE notes (id bigint);",
			},
			{
				name: "0002_add_body.sql",
				sql: "ALTER TABLE notes ADD COLUMN body text;",
			},
		]);
	});

	test("finds no migrations for a package whose package.json names none", async () => {
		const directory = await temporaryDirectory();
		await writeMigratingNotesPlugin(
			join(directory, "plugin-notes"),
			undefined,
			{
				"0001_create_notes.sql": "CREATE TABLE notes (id bigint);",
			},
		);
		const { packages } = await discoverPluginPackages(directory)();

		const migrations = await (packages[0]?.loadMigrations?.() ?? []);

		expect(packages.map(({ pluginId }) => pluginId)).toEqual(["acme/notes"]);
		expect(migrations).toEqual([]);
	});

	test("refuses to read a migration whose file name does not start with a four-digit number", async () => {
		const directory = await temporaryDirectory();
		await writeMigratingNotesPlugin(
			join(directory, "plugin-notes"),
			"./migrations",
			{ "create_notes.sql": "CREATE TABLE notes (id bigint);" },
		);
		const { packages } = await discoverPluginPackages(directory)();

		const loading = packages[0]?.loadMigrations?.();

		await expect(loading).rejects.toBeInstanceOf(InvalidMigrationFileNameError);
		await expect(loading).rejects.toThrow(
			'migration file "create_notes.sql" must be named like "0001_initial_schema.sql": four digits, an underscore, lowercase letters, digits and underscores, ".sql"',
		);
	});

	test.each([
		["is not a path", 42],
		["leaves the package", "../outside"],
		["names the package itself", "."],
	])(
		"reports a package whose migrations directory %s",
		async (_case, migrations) => {
			const directory = await temporaryDirectory();
			const root = join(directory, "plugin-notes");
			await writeMigratingNotesPlugin(root, migrations, {});

			const discovery = await discoverPluginPackages(directory)();

			expect(discovery).toEqual({
				packages: [],
				unreadable: [
					{
						directory: root,
						problem:
							'workbench.plugin "migrations" must be a relative path to a directory inside the package',
					},
				],
				rejected: [],
			});
		},
	);
	test("names the client part and its catalog of a package whose package.json declares them", async () => {
		const directory = await temporaryDirectory();
		const root = join(directory, "plugin-notes");
		await writeClientNotesPlugin(root, {
			client: "./src/client/index.tsx",
			catalog: "./src/client/catalog.ts",
		});

		const { packages } = await discoverPluginPackages(directory)();

		expect(
			packages.map(({ clientEntry, clientCatalog }) => ({
				clientEntry,
				clientCatalog,
			})),
		).toEqual([
			{
				clientEntry: join(root, "src", "client", "index.tsx"),
				clientCatalog: join(root, "src", "client", "catalog.ts"),
			},
		]);
	});

	test("names no client part for a package whose package.json declares none", async () => {
		const { packages } = await discoverPluginPackages(packagesDirectory)();

		expect(
			packages.map(({ clientEntry, clientCatalog }) => [
				clientEntry,
				clientCatalog,
			]),
		).toEqual([
			[undefined, undefined],
			[undefined, undefined],
		]);
	});

	test.each([
		["is not a path", 42],
		["leaves the package", "../outside/client.tsx"],
		["names the package itself", "."],
	])("reports a package whose client part %s", async (_case, client) => {
		const directory = await temporaryDirectory();
		const root = join(directory, "plugin-notes");
		await writeClientNotesPlugin(root, {
			client,
			catalog: "./src/client/catalog.ts",
		});

		const discovery = await discoverPluginPackages(directory)();

		expect(discovery).toEqual({
			packages: [],
			unreadable: [
				{
					directory: root,
					problem:
						'workbench.plugin "client" must be a relative path to a file inside the package',
				},
			],
			rejected: [],
		});
	});

	test.each([
		["is not a path", 42],
		["leaves the package", "../outside/catalog.ts"],
		["names the package itself", "."],
	])("reports a package whose catalog %s", async (_case, catalog) => {
		const directory = await temporaryDirectory();
		const root = join(directory, "plugin-notes");
		await writeClientNotesPlugin(root, {
			client: "./src/client/index.tsx",
			catalog,
		});

		const discovery = await discoverPluginPackages(directory)();

		expect(discovery).toEqual({
			packages: [],
			unreadable: [
				{
					directory: root,
					problem:
						'workbench.plugin "catalog" must be a relative path to a file inside the package',
				},
			],
			rejected: [],
		});
	});

	test.each([
		[
			"names its client part but no catalog",
			{ client: "./src/client/index.tsx" },
		],
		[
			"names a catalog but no client part",
			{ catalog: "./src/client/catalog.ts" },
		],
	])("reports a package that %s", async (_case, declared) => {
		const directory = await temporaryDirectory();
		const root = join(directory, "plugin-notes");
		await writeClientNotesPlugin(root, declared);

		const discovery = await discoverPluginPackages(directory)();

		expect(discovery).toEqual({
			packages: [],
			unreadable: [
				{
					directory: root,
					problem:
						'workbench.plugin must declare both "client" and "catalog" for a client part, or neither',
				},
			],
			rejected: [],
		});
	});
});
