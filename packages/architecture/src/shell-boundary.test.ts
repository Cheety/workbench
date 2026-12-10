import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	describeShellBoundaryViolation,
	findShellBoundaryViolations,
	SHARED_CORE_FILES,
	type SharedCoreFiles,
} from "./shell-boundary.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const SHARED: SharedCoreFiles = {
	instance: ["command-name.ts"],
	shell: ["client/shell-release.ts"],
};

// A core in which each side imports the one file the other side shares.
const CORE = {
	"core/src/command-name.ts": "export const COMMAND_NAME = /^[a-z]+$/;",
	"core/src/kernel.ts": "export const kernel = {};",
	"core/src/server.ts":
		'import { SHELL_PATH } from "./client/shell-release.ts";',
	"core/src/client/shell-release.ts": 'export const SHELL_PATH = "/";',
	"core/src/client/session.ts": "export const session = {};",
	"core/src/client/commands.ts":
		'import { COMMAND_NAME } from "../command-name.ts";',
};

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries({ ...CORE, ...files })) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("imports between the shell and the instance in the core", () => {
	test("are allowed for the files each side shares with the other", async () => {
		const packages = await packagesDirectoryWith({});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([]);
	});

	test.each([
		["core/src/client/shell.tsx", "../kernel.ts"],
		["core/src/client/docking/region-dock.tsx", "../../kernel.ts"],
		["core/src/client/testing/failing-page.tsx", "../../kernel.ts"],
		["core/src/client/shell.tsx", "../testing/postgres.ts"],
		["core/src/client/shell.tsx", "../migrations/0001-core.sql"],
		["core/src/client/shell.tsx", "../kernel"],
	])(
		"rejects in the shell file %s the import of %s",
		async (file, importPath) => {
			const packages = await packagesDirectoryWith({
				[file]: `import "${importPath}";`,
			});

			expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
				{ rule: "shell_imports_instance", file, importPath },
			]);
		},
	);

	test.each([
		["core/src/http-api.ts", "./client/session.ts"],
		["core/src/http-api.ts", "./client/docking/region-dock.tsx"],
		["core/src/http-api.ts", "./client/messages/de.json"],
	])(
		"rejects in the instance file %s the import of %s",
		async (file, importPath) => {
			const packages = await packagesDirectoryWith({
				[file]: `import "${importPath}";`,
			});

			expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
				{ rule: "instance_imports_shell", file, importPath },
			]);
		},
	);

	test.each([
		['import type { Kernel } from "../kernel.ts";'],
		['export { kernel } from "../kernel.ts";'],
		['const { kernel } = await import("../kernel.ts");'],
	])("are found in every form of an import: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/client/shell.tsx": source,
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
			{
				rule: "shell_imports_instance",
				file: "core/src/client/shell.tsx",
				importPath: "../kernel.ts",
			},
		]);
	});

	test("rejects in a file the shell may import the import of a file of the instance it may not", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/command-name.ts": 'import { kernel } from "./kernel.ts";',
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
			{
				rule: "shared_file_imports_instance",
				file: "core/src/command-name.ts",
				importPath: "./kernel.ts",
			},
		]);
	});

	test("rejects in a file the instance may import the import of a file of the shell it may not", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/client/shell-release.ts":
				'import { session } from "./session.ts";',
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
			{
				rule: "shared_file_imports_shell",
				file: "core/src/client/shell-release.ts",
				importPath: "./session.ts",
			},
		]);
	});

	test("allows a shared file to import another shared file of its side", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/command-name.ts": 'import { quote } from "./quote.ts";',
			"core/src/quote.ts": "export const quote = JSON.stringify;",
		});

		expect(
			await findShellBoundaryViolations(packages, {
				...SHARED,
				instance: ["command-name.ts", "quote.ts"],
			}),
		).toEqual([]);
	});

	test.each([
		["instance", "camel-case.ts"],
		["shell", "client/shared-modules.ts"],
	] as const)(
		"rejects a shared file of the %s that the other side does not import: %s",
		async (side, file) => {
			const packages = await packagesDirectoryWith({
				[`core/src/${file}`]: "export const unused = true;",
			});

			expect(
				await findShellBoundaryViolations(packages, {
					...SHARED,
					[side]: [...SHARED[side], file],
				}),
			).toEqual([{ rule: "unused_shared_file", file: `core/src/${file}` }]);
		},
	);

	test("rejects a shared file that only a test of the other side imports", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/client/commands.ts": "export const commands = [];",
			"core/src/client/commands.test.ts":
				'import { COMMAND_NAME } from "../command-name.ts";',
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
			{ rule: "unused_shared_file", file: "core/src/command-name.ts" },
		]);
	});

	test("are not restricted within one side and towards other packages", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/http-api.ts": [
				'import { kernel } from "./kernel.ts";',
				'import { z } from "zod";',
				'import { definePlugin } from "@workbench/sdk";',
			].join("\n"),
			"core/src/client/shell.tsx": [
				'import { session } from "./session.ts";',
				'import { Button } from "@workbench/ui";',
				'import { useState } from "react";',
			].join("\n"),
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([]);
	});

	test.each([
		["core/src/shell-end-to-end.test.ts", "./client/session.ts"],
		["core/src/client/session.test.ts", "../kernel.ts"],
		["core/src/testing/client-parts.ts", "../client/session.ts"],
	])(
		"are not looked for in %s, a test or the test harness, which runs both sides",
		async (file, importPath) => {
			const packages = await packagesDirectoryWith({
				[file]: `import "${importPath}";`,
			});

			expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([]);
		},
	);

	test("are not looked for in other packages and in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"plugin-notes/src/client/index.tsx": 'import "../plugin.ts";',
			"core/src/client/node_modules/vendor/index.js":
				'import "../../../kernel.ts";',
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([]);
	});

	test("are sorted by file", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/http-api.ts": 'import "./client/session.ts";',
			"core/src/client/shell.tsx": 'import "../kernel.ts";',
		});

		expect(await findShellBoundaryViolations(packages, SHARED)).toEqual([
			{
				rule: "shell_imports_instance",
				file: "core/src/client/shell.tsx",
				importPath: "../kernel.ts",
			},
			{
				rule: "instance_imports_shell",
				file: "core/src/http-api.ts",
				importPath: "./client/session.ts",
			},
		]);
	});

	test.each([
		[
			{
				rule: "shell_imports_instance",
				file: "core/src/client/shell.tsx",
				importPath: "../kernel.ts",
			},
			'core/src/client/shell.tsx imports "../kernel.ts", a file of the instance: the shell imports from outside client/ only the files that SHARED_CORE_FILES.instance in packages/architecture/src/shell-boundary.ts names, and reaches everything else through an operation; knowledge both sides need (a name, a pattern, a schema of the wire) goes into a file of its own that imports nothing of the instance and is then listed there (ADR-0077)',
		],
		[
			{
				rule: "instance_imports_shell",
				file: "core/src/http-api.ts",
				importPath: "./client/session.ts",
			},
			'core/src/http-api.ts imports "./client/session.ts", a file of the shell: the instance imports from client/ only the files that SHARED_CORE_FILES.shell in packages/architecture/src/shell-boundary.ts names; knowledge both sides need (a path, a schema of the wire) goes into a file of its own that imports nothing else of the shell and is then listed there (ADR-0077)',
		],
		[
			{
				rule: "shared_file_imports_instance",
				file: "core/src/command-name.ts",
				importPath: "./kernel.ts",
			},
			'core/src/command-name.ts is shared with the shell and imports "./kernel.ts", a file of the instance that is not: whatever a shared file imports is loaded and type-checked on both sides, so it imports from the core only files that SHARED_CORE_FILES.instance in packages/architecture/src/shell-boundary.ts names; move the part that needs the import out of the shared file (ADR-0077)',
		],
		[
			{
				rule: "shared_file_imports_shell",
				file: "core/src/client/shell-release.ts",
				importPath: "./session.ts",
			},
			'core/src/client/shell-release.ts is shared with the instance and imports "./session.ts", a file of the shell that is not: whatever a shared file imports is loaded and type-checked on both sides, so it imports from the core only files that SHARED_CORE_FILES.shell in packages/architecture/src/shell-boundary.ts names; move the part that needs the import out of the shared file (ADR-0077)',
		],
		[
			{ rule: "unused_shared_file", file: "core/src/camel-case.ts" },
			"core/src/camel-case.ts is listed in SHARED_CORE_FILES in packages/architecture/src/shell-boundary.ts, but the other side does not import it, neither directly nor through another shared file: remove it from the list, which names only what both sides need (ADR-0077)",
		],
	] as const)(
		"are described with their place and the way to share instead: $rule",
		(violation, description) => {
			expect(describeShellBoundaryViolation(violation)).toBe(description);
		},
	);
});

describe("the core of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("includes the shell, whose imports of the instance are found", async () => {
		const violations = await findShellBoundaryViolations(packages, {
			...SHARED_CORE_FILES,
			instance: [],
		});

		expect(violations).toContainEqual({
			rule: "shell_imports_instance",
			file: "core/src/client/commands.ts",
			importPath: "../command-name.ts",
		});
	});

	test("includes the instance, whose imports of the shell are found", async () => {
		const violations = await findShellBoundaryViolations(packages, {
			...SHARED_CORE_FILES,
			shell: [],
		});

		expect(violations).toContainEqual({
			rule: "instance_imports_shell",
			file: "core/src/server.ts",
			importPath: "./client/shell-release.ts",
		});
	});

	test("imports between the shell and the instance only the shared files", async () => {
		expect(
			(await findShellBoundaryViolations(packages, SHARED_CORE_FILES)).map(
				describeShellBoundaryViolation,
			),
		).toEqual([]);
	});
});
