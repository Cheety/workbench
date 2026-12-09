import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPluginPackage } from "./plugin-package-check.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

type PackageFiles = Readonly<Record<string, string>>;

async function writePackage(files: PackageFiles): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "workbench-package-check-"));
	temporaryDirectories.push(root);
	for (const [path, content] of Object.entries(files))
		await Bun.write(join(root, path), content);
	return root;
}

function packageJson(plugin: Readonly<Record<string, unknown>>): string {
	return JSON.stringify({
		name: "@acme/plugin-notes",
		version: "1.2.0",
		workbench: { plugin },
	});
}

const NOTES_ENTRY = 'export default { manifest: { name: "acme/notes" } };';

const NOTES_MIGRATION = "CREATE TABLE notes (id text PRIMARY KEY);";

const NOTES_CATALOG = `export default {
	messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
};`;

function notesPackage(overrides: PackageFiles = {}): PackageFiles {
	return {
		"package.json": packageJson({
			name: "acme/notes",
			entry: "./src/plugin.ts",
			migrations: "./migrations",
			client: "./src/client/index.tsx",
			catalog: "./src/client/catalog.ts",
		}),
		"src/plugin.ts": `export default { manifest: { name: "acme/notes", essential: true, capabilities: ["database"] } };`,
		"migrations/0001_create_notes.sql": NOTES_MIGRATION,
		"src/client/index.tsx": "export default {};",
		"src/client/catalog.ts": NOTES_CATALOG,
		...overrides,
	};
}

describe("checking a package that declares no plugin", () => {
	test.each([
		["has no package.json", {}],
		[
			"has a package.json without workbench.plugin",
			{ "package.json": JSON.stringify({ name: "@acme/library" }) },
		],
	])("finds no plugin in a package that %s", async (_case, files) => {
		const root = await writePackage(files);

		const check = await checkPluginPackage(root);

		expect(check).toEqual({ kind: "not_a_plugin" });
	});
});

describe("checking a package whose plugin declaration cannot be used", () => {
	test("rejects a package.json that is not valid JSON, names the package and no publisher", async () => {
		const root = await writePackage({ "package.json": '{ "name": ' });

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: null,
			problems: [`${root}: package.json is not valid JSON`],
		});
	});

	test("rejects a declaration without a plugin ID, names the package and no publisher", async () => {
		const root = await writePackage({
			"package.json": packageJson({ name: "notes", entry: "./src/plugin.ts" }),
			"src/plugin.ts": NOTES_ENTRY,
		});

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: null,
			problems: [
				`${root}: workbench.plugin must declare the plugin ID as "name" (publisher/name, such as "workbench/reference") and the "entry" path`,
			],
		});
	});

	test.each([
		[
			"no entry",
			{ name: "acme/notes" },
			'workbench.plugin must declare the plugin ID as "name" (publisher/name, such as "workbench/reference") and the "entry" path',
		],
		[
			"an entry outside the package",
			{ name: "acme/notes", entry: "../plugin.ts" },
			'workbench.plugin "entry" must be a relative path to a file inside the package',
		],
		[
			"a catalog outside the package",
			{
				name: "acme/notes",
				entry: "./src/plugin.ts",
				client: "./src/client/index.tsx",
				catalog: "/catalog.ts",
			},
			'workbench.plugin "catalog" must be a relative path to a file inside the package',
		],
	])(
		"rejects a declaration with a valid plugin ID but %s, names the package and the publisher",
		async (_case, plugin, problem) => {
			const root = await writePackage({ "package.json": packageJson(plugin) });

			const check = await checkPluginPackage(root);

			expect(check).toEqual({
				kind: "invalid",
				publisher: "acme",
				problems: [`${root}: ${problem}`],
			});
		},
	);
});

describe("checking a valid plugin package", () => {
	test("describes the plugin with its publisher, version, entry, migrations and client part", async () => {
		const root = await writePackage(notesPackage());

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "plugin",
			pluginPackage: {
				root,
				packageName: "@acme/plugin-notes",
				pluginId: "acme/notes",
				publisher: "acme",
				version: "1.2.0",
				description: null,
				essential: true,
				workbench: null,
				requires: {},
				optional: {},
				entry: join(root, "src", "plugin.ts"),
				migrations: [{ name: "0001_create_notes.sql", sql: NOTES_MIGRATION }],
				client: {
					entry: join(root, "src", "client", "index.tsx"),
					catalog: {
						messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
						views: [{ id: "notes", title: "notes", regions: ["main"] }],
						commands: [],
						contributions: [],
						settings: [],
						layout: false,
					},
				},
			},
		});
	});

	test("describes a plugin without migrations or client part", async () => {
		const root = await writePackage({
			"package.json": packageJson({
				name: "acme/notes",
				entry: "./src/plugin.ts",
			}),
			"src/plugin.ts": NOTES_ENTRY,
		});

		const check = await checkPluginPackage(root);

		expect(check).toMatchObject({
			kind: "plugin",
			pluginPackage: { essential: false, migrations: [], client: undefined },
		});
	});
});

describe("checking a plugin package whose parts are invalid", () => {
	test("rejects a manifest that differs from the declaration and names the package and its publisher", async () => {
		const root = await writePackage(
			notesPackage({
				"src/plugin.ts": `export default { manifest: { name: "acme/chores", capabilities: ["database"] } };`,
			}),
		);

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: "acme",
			problems: [
				'plugin package "@acme/plugin-notes" has an invalid manifest: manifest.name "acme/chores" differs from the plugin ID "acme/notes" that package.json declares',
			],
		});
	});

	test("rejects a plugin entry that throws on import and names the error", async () => {
		const root = await writePackage(
			notesPackage({
				"src/plugin.ts": 'throw new TypeError("broken on import");',
			}),
		);

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: "acme",
			problems: [
				'plugin package "@acme/plugin-notes" has an invalid manifest: plugin entry failed to load (TypeError: broken on import)',
			],
		});
	});

	test("rejects a catalog that throws on import and names the plugin", async () => {
		const root = await writePackage(
			notesPackage({
				"src/client/catalog.ts": 'throw new TypeError("catalog broken");',
			}),
		);

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: "acme",
			problems: [
				`the catalog of the plugin "acme/notes" in ${join(root, "src", "client", "catalog.ts")} is invalid: TypeError: catalog broken`,
			],
		});
	});

	test("rejects a catalog of the wrong shape and names the field", async () => {
		const root = await writePackage(
			notesPackage({
				"src/client/catalog.ts": NOTES_CATALOG.replace(
					', regions: ["main"]',
					"",
				),
			}),
		);

		const check = await checkPluginPackage(root);

		const problems = check.kind === "invalid" ? check.problems : [];
		expect(problems).toHaveLength(1);
		const [problem] = problems;
		expect(problem).toStartWith(
			`the catalog of the plugin "acme/notes" in ${join(root, "src", "client", "catalog.ts")} is invalid: `,
		);
		expect(problem).toContain("views[0].regions");
	});

	test("rejects migrations whose directory is missing and names the package", async () => {
		const { "migrations/0001_create_notes.sql": _, ...withoutMigrations } =
			notesPackage();
		const root = await writePackage(withoutMigrations);

		const check = await checkPluginPackage(root);

		const problems = check.kind === "invalid" ? check.problems : [];
		expect(problems).toHaveLength(1);
		const [problem] = problems;
		expect(problem).toStartWith(
			`the migrations of the plugin package "@acme/plugin-notes" in ${join(root, "migrations")} cannot be read: `,
		);
		expect(problem).toContain("ENOENT");
	});

	test("rejects a migration whose file name breaks the naming rule", async () => {
		const root = await writePackage(
			notesPackage({ "migrations/create_notes.sql": NOTES_MIGRATION }),
		);

		const check = await checkPluginPackage(root);

		expect(check).toEqual({
			kind: "invalid",
			publisher: "acme",
			problems: [
				`the migrations of the plugin package "@acme/plugin-notes" in ${join(root, "migrations")} cannot be read: InvalidMigrationFileNameError: migration file "create_notes.sql" must be named like "0001_initial_schema.sql": four digits, an underscore, lowercase letters, digits and underscores, ".sql"`,
			],
		});
	});

	test("reports the problems of every part at once", async () => {
		const root = await writePackage(
			notesPackage({
				"src/plugin.ts": 'throw new TypeError("broken on import");',
				"src/client/catalog.ts": 'throw new TypeError("catalog broken");',
			}),
		);

		const check = await checkPluginPackage(root);

		expect(check).toMatchObject({
			kind: "invalid",
			publisher: "acme",
			problems: [
				expect.stringContaining("plugin entry failed to load"),
				expect.stringContaining('the catalog of the plugin "acme/notes"'),
			],
		});
	});
});
