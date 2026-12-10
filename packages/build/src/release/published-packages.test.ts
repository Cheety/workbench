import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { reproducibleTarball } from "../tarball.ts";
import {
	buildExampleMonorepo,
	type ExampleMonorepo,
} from "./example-monorepo.ts";
import { type LocalRegistry, startLocalRegistry } from "./local-registry.ts";
import {
	checkDependenciesPublished,
	distTagOf,
	PackError,
	packPublishedPackage,
	releaseOfTag,
	releaseOfTagIn,
	workspaceVersionOf,
} from "./published-packages.ts";

const INSTALL_TIMEOUT_MS = 300_000;

const WORKSPACE_ROOT = join(import.meta.dir, "..", "..", "..", "..");

const REGISTRY_TIMEOUT_MS = 10_000;

const sourceSchema = z.object({
	publisher: z.string(),
	plugins: z.array(z.object({ id: z.string(), version: z.string() })),
});

const installedManifestSchema = z.object({
	dependencies: z.record(z.string(), z.string()),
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
		monorepo = await buildExampleMonorepo(file, Bun.env);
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

	test("depends on the published SDK and design system and on third-party libraries, not on the Core", async () => {
		const manifest = installedManifestSchema.parse(
			await Bun.file(
				join(
					example().directory,
					"node_modules",
					"@cheety",
					"workbench-build",
					"package.json",
				),
			).json(),
		);

		expect(manifest.dependencies).toEqual({
			"@workbench/sdk": expect.stringMatching(/^npm:@cheety\/workbench-sdk@/),
			"@workbench/ui": expect.stringMatching(/^npm:@cheety\/workbench-ui@/),
			"@tailwindcss/cli": expect.any(String),
			zod: expect.any(String),
		});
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
	let packagesDirectory: string | undefined;

	afterEach(async () => {
		if (packagesDirectory !== undefined)
			await rm(packagesDirectory, { recursive: true, force: true });
		packagesDirectory = undefined;
	});

	test.each([
		["1.2.3", "latest"],
		["1.2.3-rc.1", "next"],
	] as const)(
		"names the package and version %s of its package.json under the dist-tag %s",
		async (version, distTag) => {
			packagesDirectory = await mkdtemp(join(tmpdir(), "workbench-packages-"));
			await Bun.write(
				join(packagesDirectory, "ui", "package.json"),
				JSON.stringify({ name: "@workbench/ui", version }),
			);

			const release = await releaseOfTagIn(`ui-v${version}`, packagesDirectory);

			expect(release).toEqual({ name: "ui", version, distTag });
		},
	);

	test.each([
		["1.2.3", "latest"],
		["1.2.3-rc.1", "next"],
		["0.2.0-beta", "next"],
	] as const)(
		"publishes version %s under the dist-tag %s",
		(version, distTag) => {
			expect(distTagOf(version)).toBe(distTag);
		},
	);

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
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	}

	test("prints the tarball and the dist-tag as outputs of a step", async () => {
		const output = await mkdtemp(join(tmpdir(), "workbench-pack-command-"));
		try {
			const version = await workspaceVersionOf("sdk");

			const { exitCode, stdout } = await pack([
				"--tag",
				`sdk-v${version}`,
				"--output",
				output,
			]);

			expect({ exitCode, stdout }).toEqual({
				exitCode: 0,
				stdout: `tarball=${join(output, `cheety-workbench-sdk-${version}.tgz`)}\ndist-tag=${distTagOf(version)}\n`,
			});
		} finally {
			await rm(output, { recursive: true, force: true });
		}
	});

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

describe("the dependencies of a packed package on the registry", () => {
	let scratch: string | undefined;
	let ui: string | undefined;
	let sdk: string | undefined;
	let otherSdk: string | undefined;
	let registry: LocalRegistry | undefined;

	beforeAll(async () => {
		scratch = await mkdtemp(join(tmpdir(), "workbench-dependencies-"));
		ui = (await packPublishedPackage("ui", scratch)).file;
		sdk = (await packPublishedPackage("sdk", scratch)).file;
		otherSdk = join(scratch, "other-sdk.tgz");
		await Bun.write(
			otherSdk,
			reproducibleTarball(
				new Map([
					[
						"package/package.json",
						new TextEncoder().encode(
							JSON.stringify({
								name: "@cheety/workbench-sdk",
								version: "0.0.1",
							}),
						),
					],
				]),
			),
		);
	});

	afterAll(async () => {
		await registry?.stop();
		if (scratch !== undefined)
			await rm(scratch, { recursive: true, force: true });
	});

	function file(path: string | undefined): string {
		if (path === undefined) throw new Error("the packed package is missing");
		return path;
	}

	async function registryOffering(
		tarballs: readonly (string | undefined)[],
	): Promise<string> {
		await registry?.stop();
		registry = await startLocalRegistry({
			workspaceRoot: WORKSPACE_ROOT,
			tarballs: tarballs.map(file),
		});
		return registry.url;
	}

	test("are accepted when the registry offers the versions the package aliases", async () => {
		const url = await registryOffering([sdk]);

		await expect(
			checkDependenciesPublished(file(ui), {
				url,
				token: undefined,
				timeoutMs: REGISTRY_TIMEOUT_MS,
			}),
		).resolves.toBeUndefined();
	});

	test.each([
		["the package is missing", () => []],
		["only another version is offered", () => [otherSdk]],
	] as const)(
		"are rejected naming the missing version when %s",
		async (_case, offered) => {
			const url = await registryOffering(offered());
			const version = await workspaceVersionOf("sdk");

			await expect(
				checkDependenciesPublished(file(ui), {
					url,
					token: undefined,
					timeoutMs: REGISTRY_TIMEOUT_MS,
				}),
			).rejects.toThrow(
				new PackError(
					`@cheety/workbench-ui depends on @cheety/workbench-sdk ${version}, which ${url} does not offer; publish it first`,
				),
			);
		},
	);

	test("end the check command with exit code 1 when a version is missing", async () => {
		const url = await registryOffering([]);
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "check-dependencies.ts"),
				"--tarball",
				file(ui),
				"--registry",
				url,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [exitCode, stderr] = await Promise.all([
			child.exited,
			new Response(child.stderr).text(),
		]);

		expect({ exitCode, stderr }).toEqual({
			exitCode: 1,
			stderr: expect.stringContaining("depends on @cheety/workbench-sdk"),
		});
	});
});
