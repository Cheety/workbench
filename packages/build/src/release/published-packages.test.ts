import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
	buildExampleMonorepo,
	type ExampleMonorepo,
} from "./example-monorepo.ts";
import {
	PackError,
	packPublishedPackage,
	releaseOfTag,
	workspaceVersionOf,
} from "./published-packages.ts";

const INSTALL_TIMEOUT_MS = 300_000;

const sourceSchema = z.object({
	publisher: z.string(),
	plugins: z.array(z.object({ id: z.string(), version: z.string() })),
});

async function filesBelow(directory: string): Promise<readonly string[]> {
	return (
		await Array.fromAsync(
			new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true }),
		)
	).sort();
}

describe("the build tool installed from the registry", () => {
	let packed: string | undefined;
	let monorepo: ExampleMonorepo | undefined;

	beforeAll(async () => {
		packed = await mkdtemp(join(tmpdir(), "workbench-packed-"));
		const { file } = await packPublishedPackage("build", packed);
		monorepo = await buildExampleMonorepo(file);
	}, INSTALL_TIMEOUT_MS);

	afterAll(async () => {
		await monorepo?.remove();
		if (packed !== undefined)
			await rm(packed, { recursive: true, force: true });
	});

	function example(): ExampleMonorepo {
		if (monorepo === undefined)
			throw new Error("the example monorepo is missing");
		return monorepo;
	}

	test("builds the plugins of a monorepo outside the workspace", async () => {
		const { installation, build, output } = example();

		expect({ installation, build }).toMatchObject({
			installation: { exitCode: 0 },
			build: { exitCode: 0 },
		});
		expect(
			sourceSchema.parse(
				await Bun.file(join(output, "workbench-source.json")).json(),
			),
		).toEqual({
			publisher: "acme",
			plugins: [{ id: "acme/notes", version: "1.2.0" }],
		});
		expect(await readdir(output)).toContain("acme-notes-1.2.0.tar.gz");
	});

	test("ships the bundled CLI, the template and the README", async () => {
		expect(
			await filesBelow(
				join(example().directory, "node_modules", "@cheety", "workbench-build"),
			),
		).toEqual([
			"LICENSE",
			"README.md",
			"dist/cli.js",
			"package.json",
			"templates/publish-plugins.yml",
		]);
	});

	test("installs without the Core", async () => {
		const store = await readdir(
			join(example().directory, "node_modules", ".bun"),
		);

		expect(store.filter((entry) => entry.startsWith("@workbench+"))).toEqual(
			[],
		);
		expect(
			store.some((entry) => entry.startsWith("@cheety+workbench-sdk@")),
		).toBe(true);
	});

	test("installs the SDK as sources without its tests", async () => {
		const files = await filesBelow(
			join(example().directory, "node_modules", "@workbench", "sdk"),
		);

		expect(files).toContain("src/index.ts");
		expect(files).toContain("src/client/index.ts");
		expect(files.filter((file) => file.includes(".test."))).toEqual([]);
	});
});

describe("the tag of a package release", () => {
	test("names the package and the version of its package.json", async () => {
		const version = await workspaceVersionOf("ui");

		expect(await releaseOfTag(`ui-v${version}`)).toEqual({
			name: "ui",
			version,
		});
	});

	test.each([
		["names a version its package.json does not carry", "sdk-v99.0.0"],
		["names a package that is not published", "core-v0.1.0"],
		["is no package release", "v0.1.0"],
	])("is rejected when it %s", async (_case, tag) => {
		await expect(releaseOfTag(tag)).rejects.toBeInstanceOf(PackError);
	});
});

describe("the pack command", () => {
	async function pack(args: readonly string[]) {
		const child = Bun.spawn(
			[process.execPath, join(import.meta.dir, "pack.ts"), ...args],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [exitCode, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);
		return { exitCode, stderr };
	}

	test.each([
		["--output is missing", ["--tag", "sdk-v0.1.0"]],
		["an option is unknown", ["--tag", "sdk-v0.1.0", "--output", ".", "--x"]],
	])("ends with exit code 2 and the usage when %s", async (_case, args) => {
		expect(await pack(args)).toMatchObject({
			exitCode: 2,
			stderr: expect.stringContaining("usage: pack.ts"),
		});
	});

	test("ends with exit code 1 when the tag names another version", async () => {
		expect(await pack(["--tag", "sdk-v99.0.0", "--output", "."])).toMatchObject(
			{
				exitCode: 1,
				stderr: expect.stringContaining("names version 99.0.0"),
			},
		);
	});
});
