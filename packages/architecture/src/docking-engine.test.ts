import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findDockingEngineImports } from "./docking-engine.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const BOARD_PLUGIN = {
	"plugin-board/package.json": JSON.stringify({
		name: "@fixture/plugin-board",
		workbench: {
			plugin: {
				name: "board",
				entry: "./src/plugin.ts",
				client: "./src/client/index.tsx",
			},
		},
	}),
	"plugin-board/src/plugin.ts": "export default {};",
	"plugin-board/src/client/index.tsx": "export default {};",
};

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries({ ...BOARD_PLUGIN, ...files })) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("imports of the docking engine", () => {
	test.each([
		["plugin-board/src/client/index.tsx", "dockview-react"],
		["plugin-board/src/plugin.ts", "dockview"],
		["plugin-board/src/client/board.test.tsx", "dockview-core"],
		["plugin-board/src/client/index.tsx", "dockview/dist/styles/dockview.css"],
		[
			"plugin-board/src/client/index.tsx",
			"../../../node_modules/dockview-react/dist/package/main.esm.mjs",
		],
		["core/src/client/shell.test.tsx", "dockview-react"],
		["core/src/client/shell.tsx", "dockview-react"],
		["architecture/src/layout-rules.ts", "dockview-react"],
		["ui/src/dock.tsx", "dockview-react"],
	])("rejects in %s the import of %s", async (file, importPath) => {
		const packages = await packagesDirectoryWith({
			[file]: `import { DockviewReact } from "${importPath}";`,
		});

		expect(await findDockingEngineImports(packages)).toEqual([
			{ file, importPath },
		]);
	});

	test("allows the docking of the shell in the core, the fixtures of the architecture tests and packages named only alike", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/client/docking/region-dock.tsx":
				'import { DockviewReact } from "dockview-react";',
			"architecture/src/layout-rules.test.ts":
				"const fixture = 'import { DockviewReact } from \"dockview-react\";';",
			"plugin-board/src/client/index.tsx":
				'import { dock } from "@fixture/dockview-like";',
		});

		expect(await findDockingEngineImports(packages)).toEqual([]);
	});

	test("ignores installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-board/node_modules/dockview-react/index.js":
				'export * from "dockview";',
		});

		expect(await findDockingEngineImports(packages)).toEqual([]);
	});
});

describe("the packages of this repository", () => {
	test("import the docking engine only in the docking of the shell", async () => {
		const packages = join(import.meta.dir, "..", "..");

		expect(await findDockingEngineImports(packages)).toEqual([]);
	});
});
