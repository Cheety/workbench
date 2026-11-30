import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	findPluginBoundaryViolations,
	findPluginPackages,
} from "./plugin-boundaries.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const NOTES_PLUGIN = {
	"plugin-notes/package.json": JSON.stringify({
		name: "@fixture/plugin-notes",
		exports: { "./contract": "./src/contract/index.ts" },
		workbench: { plugin: { name: "notes", entry: "./src/plugin.ts" } },
	}),
	"plugin-notes/src/plugin.ts": 'import { store } from "./store.ts";',
	"plugin-notes/src/store.ts": "export const store = new Map();",
	"plugin-notes/src/contract/index.ts": "export type Note = { id: string };",
};

const STORE = "@fixture/plugin-notes/src/store.ts";
const CONTRACT = "@fixture/plugin-notes/contract";

const BOARD_PACKAGE_JSON = JSON.stringify({
	name: "@fixture/plugin-board",
	workbench: { plugin: { name: "board", entry: "./src/plugin.ts" } },
});

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

function boardPluginImporting(source: string): Record<string, string> {
	return {
		...NOTES_PLUGIN,
		"plugin-board/package.json": BOARD_PACKAGE_JSON,
		"plugin-board/src/plugin.ts": source,
	};
}

describe("imports between plugins", () => {
	test("rejects an import from the inside of a foreign plugin", async () => {
		const packages = await packagesDirectoryWith(
			boardPluginImporting(
				'import { store } from "@fixture/plugin-notes/src/store.ts";',
			),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "foreign_plugin_internals",
				file: "plugin-board/src/plugin.ts",
				importPath: "@fixture/plugin-notes/src/store.ts",
			},
		]);
	});

	test.each([
		[`import type { Store } from "${STORE}";`, STORE],
		[`export type { Store } from "${STORE}";`, STORE],
		[`type Store = import("${STORE}").Store;`, STORE],
		[`const notes = await import("${STORE}");`, STORE],
		[`const notes = await import(\`${STORE}\`);`, STORE],
		[`import "${STORE}";`, STORE],
		[`const notes = await import(/* lazy */ "${STORE}");`, STORE],
		[`const notes = await import(\n\t// lazy\n\t"${STORE}"\n);`, STORE],
		[`const path = require.resolve("${STORE}");`, STORE],
		[`const url = import.meta.resolve("${STORE}");`, STORE],
		[`mock.module("${STORE}", () => ({}));`, STORE],
		[`/// <reference types="${STORE}" />`, STORE],
		[
			'/// <reference path="../../plugin-notes/src/store.ts" />',
			"../../plugin-notes/src/store.ts",
		],
		[`import "${CONTRACT}/../src/store.ts";`, `${CONTRACT}/../src/store.ts`],
		[`import "${CONTRACT}ual";`, `${CONTRACT}ual`],
		[`import "${CONTRACT}/index.ts";`, `${CONTRACT}/index.ts`],
	])(
		"rejects every form of import from the inside of a foreign plugin: %s",
		async (source, importPath) => {
			const packages = await packagesDirectoryWith(
				boardPluginImporting(source),
			);

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{
					rule: "foreign_plugin_internals",
					file: "plugin-board/src/plugin.ts",
					importPath,
				},
			]);
		},
	);

	test("rejects the root of a foreign plugin package, which is not its contract", async () => {
		const packages = await packagesDirectoryWith(
			boardPluginImporting('import notes from "@fixture/plugin-notes";'),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "foreign_plugin_internals",
				file: "plugin-board/src/plugin.ts",
				importPath: "@fixture/plugin-notes",
			},
		]);
	});

	test.each([
		["../../plugin-notes/src/store.ts"],
		["../../plugin-notes/src/contract/index.ts"],
		["../../plugin-notes"],
		["../../plugin-notes/"],
		["../../node_modules/@fixture/plugin-notes/src/store.ts"],
		["../node_modules/@fixture/plugin-notes"],
		["/srv/workbench/node_modules/@fixture/plugin-notes/contract"],
	])("rejects a path import into a foreign plugin: %s", async (importPath) => {
		const packages = await packagesDirectoryWith(
			boardPluginImporting(`import { store } from "${importPath}";`),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "foreign_plugin_internals",
				file: "plugin-board/src/plugin.ts",
				importPath,
			},
		]);
	});

	test("allows an import from the contract export of a foreign plugin", async () => {
		const packages = await packagesDirectoryWith(
			boardPluginImporting(
				'import { Note } from "@fixture/plugin-notes/contract";',
			),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test.each([
		[`const notes = await import(\`./\${name}.ts\`);`],
		["const notes = await import(specifier);"],
		['const notes = await import("@fixture/plugin-" + name);'],
		['const notes = await import(\n\t"./notes" +\n\t\t".ts"\n);'],
		["const notes = require(specifier);"],
		[`const path = require.resolve(\`\${base}/store.ts\`);`],
		["const url = import.meta.resolve(specifier);"],
		["mock.module(specifier, () => ({}));"],
	])(
		"rejects an import whose module path is no plain string literal: %s",
		async (source) => {
			const packages = await packagesDirectoryWith(
				boardPluginImporting(source),
			);

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{ rule: "computed_import", file: "plugin-board/src/plugin.ts" },
			]);
		},
	);

	test("rejects each computed import of a file", async () => {
		const packages = await packagesDirectoryWith(
			boardPluginImporting(
				[
					"const notes = await import(specifier);",
					"const path = require.resolve(specifier);",
				].join("\n"),
			),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{ rule: "computed_import", file: "plugin-board/src/plugin.ts" },
			{ rule: "computed_import", file: "plugin-board/src/plugin.ts" },
		]);
	});

	test("allows a computed import in the tests of a plugin", async () => {
		const packages = await packagesDirectoryWith({
			...boardPluginImporting(""),
			"plugin-board/src/plugin.test.ts": `mock.module(\`./\${name}.ts\`, () => ({}));`,
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("ignores the installed dependencies of a plugin package", async () => {
		const packages = await packagesDirectoryWith({
			...boardPluginImporting(""),
			"plugin-board/node_modules/vendor/index.js":
				'import { store } from "@fixture/plugin-notes/src/store.ts";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});
});

const INSTALLED_UI_PACKAGES = {
	"node_modules/react/package.json": JSON.stringify({ name: "react" }),
	"node_modules/react-dom/package.json": JSON.stringify({
		name: "react-dom",
		peerDependencies: { react: "^19.0.0" },
	}),
	"node_modules/@workbench/ui/package.json": JSON.stringify({
		name: "@workbench/ui",
		dependencies: { react: "19.0.0" },
	}),
	"node_modules/@radix-ui/react-dialog/package.json": JSON.stringify({
		name: "@radix-ui/react-dialog",
		peerDependencies: { react: "^19.0" },
	}),
	"node_modules/component-kit/package.json": JSON.stringify({
		name: "component-kit",
		dependencies: { react: "^19.0.0" },
	}),
	"node_modules/date-math/package.json": JSON.stringify({ name: "date-math" }),
};

describe("imports of UI libraries by plugins", () => {
	test.each([
		["@radix-ui/react-dialog"],
		["component-kit/button"],
		["react-dom/client"],
	])(
		"rejects %s, a UI library other than @workbench/ui",
		async (importPath) => {
			const packages = await packagesDirectoryWith({
				...INSTALLED_UI_PACKAGES,
				...boardPluginImporting(`import { Dialog } from "${importPath}";`),
			});

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{
					rule: "foreign_ui_library",
					file: "plugin-board/src/plugin.ts",
					importPath,
				},
			]);
		},
	);

	test("allows @workbench/ui, React itself and packages that are no UI library", async () => {
		const packages = await packagesDirectoryWith({
			...INSTALLED_UI_PACKAGES,
			...boardPluginImporting(
				[
					'import { Button } from "@workbench/ui";',
					'import { useState } from "react";',
					'import { jsx } from "react/jsx-runtime";',
					'import { addDays } from "date-math";',
					'import { z } from "zod";',
				].join("\n"),
			),
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("finds a UI library installed in the plugin package itself", async () => {
		const packages = await packagesDirectoryWith({
			...boardPluginImporting('import { Dialog } from "component-kit";'),
			"plugin-board/node_modules/component-kit/package.json": JSON.stringify({
				name: "component-kit",
				peerDependencies: { react: "^19.0.0" },
			}),
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "foreign_ui_library",
				file: "plugin-board/src/plugin.ts",
				importPath: "component-kit",
			},
		]);
	});

	test("allows a UI library in the tests of a plugin", async () => {
		const packages = await packagesDirectoryWith({
			...INSTALLED_UI_PACKAGES,
			...boardPluginImporting(""),
			"plugin-board/src/plugin.test.ts":
				'import { renderToString } from "react-dom/server";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});
});

const BOARD_CLIENT_PACKAGE_JSON = JSON.stringify({
	name: "@fixture/plugin-board",
	workbench: {
		plugin: {
			name: "board",
			entry: "./src/plugin.ts",
			client: "./src/client/index.tsx",
		},
	},
});

const INSTALLED_CLIENT_PACKAGES = {
	...INSTALLED_UI_PACKAGES,
	"node_modules/bootstrap/package.json": JSON.stringify({ name: "bootstrap" }),
	"node_modules/bootstrap/dist/css/bootstrap.css": ".btn {}",
	"node_modules/@workbench/sdk/package.json": JSON.stringify({
		name: "@workbench/sdk",
	}),
};

function boardClientImporting(source: string): Record<string, string> {
	return {
		...NOTES_PLUGIN,
		...INSTALLED_CLIENT_PACKAGES,
		"plugin-board/package.json": BOARD_CLIENT_PACKAGE_JSON,
		"plugin-board/src/plugin.ts": "",
		"plugin-board/src/client/index.tsx": 'import { Board } from "./board.tsx";',
		"plugin-board/src/client/board.tsx": source,
		"plugin-board/src/client/messages/en.json": "{}",
	};
}

describe("imports of the client part of a plugin", () => {
	test.each([
		["bootstrap/dist/css/bootstrap.css"],
		["uninstalled-widgets"],
		["date-math"],
		["@workbench/sdk"],
		["@workbench/ui/shell"],
		["react-dom/client"],
		["../../../node_modules/bootstrap/dist/css/bootstrap.css"],
		["../plugin.ts"],
	])(
		"rejects %s, which is not among the imports a client part may use",
		async (importPath) => {
			const packages = await packagesDirectoryWith(
				boardClientImporting(`import "${importPath}";`),
			);

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{
					rule: "foreign_client_import",
					file: "plugin-board/src/client/board.tsx",
					importPath,
				},
			]);
		},
	);

	test("allows its own files and messages, @workbench/ui, the client API of the SDK, React and the contracts of plugins", async () => {
		const packages = await packagesDirectoryWith(
			boardClientImporting(
				[
					'import { Button } from "@workbench/ui";',
					'import { defineClientPlugin } from "@workbench/sdk/client";',
					'import { useState } from "react";',
					'import { jsx } from "react/jsx-runtime";',
					'import type { Note } from "@fixture/plugin-notes/contract";',
					'import en from "./messages/en.json";',
					'import { Board } from "./index.tsx";',
				].join("\n"),
			),
		);

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("leaves the code of the plugin outside its client part to the check for UI libraries", async () => {
		const packages = await packagesDirectoryWith({
			...boardClientImporting(""),
			"plugin-board/src/plugin.ts": 'import { addDays } from "date-math";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("allows the tests of a client part to use what they need", async () => {
		const packages = await packagesDirectoryWith({
			...boardClientImporting(""),
			"plugin-board/src/client/board.test.tsx":
				'import { renderToString } from "react-dom/server";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});
});

describe("the contract export of a plugin", () => {
	test.each([
		['import { store } from "../store.ts";', "../store.ts"],
		['import plugin from "../plugin.ts";', "../plugin.ts"],
		['/// <reference path="../store.ts" />', "../store.ts"],
		['import { notes } from "./notes.test.ts";', "./notes.test.ts"],
		[`import { store } from "${STORE}";`, STORE],
	])(
		"rejects any file of its own package outside the contract: %s",
		async (source, importPath) => {
			const packages = await packagesDirectoryWith({
				...NOTES_PLUGIN,
				"plugin-notes/src/contract/index.ts": source,
			});

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{
					rule: "contract_imports_plugin_code",
					file: "plugin-notes/src/contract/index.ts",
					importPath,
				},
			]);
		},
	);

	test("allows a contract that spans several files of its directory", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/src/contract/index.ts": [
				'export type { Note } from "./note.ts";',
				'/// <reference path="events/note-created.ts" />',
			].join("\n"),
			"plugin-notes/src/contract/note.ts": [
				'import type { NoteId } from "./ids/note-id.ts";',
				"export type Note = { id: NoteId };",
			].join("\n"),
			"plugin-notes/src/contract/ids/note-id.ts":
				"export type NoteId = string;",
			"plugin-notes/src/contract/events/note-created.ts":
				'import type { NoteId } from "../ids/note-id.ts";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("follows imports that leave out the extension or name a directory", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/src/contract/index.ts": [
				'export type { Note } from "./note";',
				'export type { NoteId } from "./ids/";',
			].join("\n"),
			"plugin-notes/src/contract/note.ts": "export type Note = {};",
			"plugin-notes/src/contract/ids/index.ts": "export type NoteId = string;",
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("rejects plugin code that a further file of the contract imports", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/src/contract/index.ts":
				'export type { Note } from "./note.ts";',
			"plugin-notes/src/contract/note.ts":
				'import { store } from "../store.ts";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "contract_imports_plugin_code",
				file: "plugin-notes/src/contract/note.ts",
				importPath: "../store.ts",
			},
		]);
	});

	test("rejects a file in the directory of the contract that the contract does not reach", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/src/contract/draft.ts": "export const draft = {};",
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "contract_beside_other_code",
				file: "plugin-notes/src/contract/draft.ts",
			},
		]);
	});

	test("rejects client code that lies beside a contract outside the directory of the entry", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/package.json": JSON.stringify({
				name: "@fixture/plugin-notes",
				exports: { "./contract": "./src/contract.ts" },
				workbench: { plugin: { name: "notes", entry: "./server/plugin.ts" } },
			}),
			"plugin-notes/server/plugin.ts": "export default {};",
			"plugin-notes/src/client/ui.tsx": "export const Ui = () => null;",
			"plugin-notes/src/contract.ts": "export type Note = { id: string };",
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "contract_beside_other_code",
				file: "plugin-notes/src/client/ui.tsx",
			},
		]);
	});

	test("rejects client code beside a contract that imports only part of it", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/package.json": JSON.stringify({
				name: "@fixture/plugin-notes",
				exports: { "./contract": "./src/contract.ts" },
				workbench: { plugin: { name: "notes", entry: "./server/plugin.ts" } },
			}),
			"plugin-notes/server/plugin.ts": "export default {};",
			"plugin-notes/src/client/app.tsx": 'import { Ui } from "./ui.tsx";',
			"plugin-notes/src/client/ui.tsx": "export const Ui = () => null;",
			"plugin-notes/src/contract.ts": 'import { Ui } from "./client/ui.tsx";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{
				rule: "contract_beside_other_code",
				file: "plugin-notes/src/client/app.tsx",
			},
		]);
	});

	test("allows tests in the directory of the contract", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/src/contract/index.test.ts": 'import "../store.ts";',
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test("allows other packages and the contracts of foreign plugins", async () => {
		const packages = await packagesDirectoryWith({
			...boardPluginImporting(""),
			"plugin-board/package.json": JSON.stringify({
				name: "@fixture/plugin-board",
				exports: { "./contract": "./src/contract/index.ts" },
				workbench: { plugin: { name: "board", entry: "./src/plugin.ts" } },
			}),
			"plugin-board/src/contract/index.ts": [
				'import type { Note } from "@fixture/plugin-notes/contract";',
				'import { z } from "zod";',
				'import type { PluginManifest } from "@workbench/sdk";',
				'export type { Board } from "@fixture/plugin-board/contract";',
			].join("\n"),
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});

	test.each([
		["./src/contract.ts", "./src/plugin.ts"],
		["./src/index.ts", "./src/server/plugin.ts"],
	])(
		"rejects the contract %s in a directory that holds the entry %s",
		async (contract, entry) => {
			const packages = await packagesDirectoryWith({
				"plugin-notes/package.json": JSON.stringify({
					name: "@fixture/plugin-notes",
					exports: { "./contract": contract },
					workbench: { plugin: { name: "notes", entry } },
				}),
			});

			expect(await findPluginBoundaryViolations(packages)).toEqual([
				{ rule: "contract_beside_entry", file: "plugin-notes/package.json" },
			]);
		},
	);

	test("rejects a contract export that does not name one file", async () => {
		const packages = await packagesDirectoryWith({
			...NOTES_PLUGIN,
			"plugin-notes/package.json": JSON.stringify({
				name: "@fixture/plugin-notes",
				exports: { "./contract": { default: "./src/plugin.ts" } },
				workbench: { plugin: { name: "notes", entry: "./src/plugin.ts" } },
			}),
		});

		expect(await findPluginBoundaryViolations(packages)).toEqual([
			{ rule: "contract_export_not_a_path", file: "plugin-notes/package.json" },
		]);
	});
});

describe("the plugin packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("include the reference plugin with its published contract", async () => {
		const plugins = await findPluginPackages(packages);

		expect(
			plugins.map(({ packageName, contract }) => ({
				packageName,
				contract: contract.kind,
			})),
		).toContainEqual({
			packageName: "@workbench/plugin-reference",
			contract: "published",
		});
	});

	test("import one another only through contracts that hold no plugin code", async () => {
		expect(await findPluginBoundaryViolations(packages)).toEqual([]);
	});
});
