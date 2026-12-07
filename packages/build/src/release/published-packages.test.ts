import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { type LocalRegistry, startLocalRegistry } from "./local-registry.ts";
import {
	PackError,
	type PackedPackage,
	packPublishedPackage,
	releaseOfTag,
} from "./published-packages.ts";

const INSTALL_TIMEOUT_MS = 300_000;

const WORKSPACE_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

const BASE_URL = "https://example.org/acme/plugins/releases/download/v1.2.0/";

const sourceSchema = z.object({
	publisher: z.string(),
	plugins: z.array(z.object({ id: z.string(), version: z.string() })),
});

const workspaceManifestSchema = z.object({ version: z.string() });

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

async function workspaceVersionOf(directory: string): Promise<string> {
	return workspaceManifestSchema.parse(
		await Bun.file(
			join(WORKSPACE_ROOT, "packages", directory, "package.json"),
		).json(),
	).version;
}

type Run = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

async function run(command: readonly string[], cwd: string): Promise<Run> {
	const child = Bun.spawn([...command], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...Bun.env,
			PATH: `${dirname(process.execPath)}:${Bun.env.PATH ?? ""}`,
		},
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

async function filesBelow(directory: string): Promise<readonly string[]> {
	return (
		await Array.fromAsync(
			new Bun.Glob("**/*").scan({ cwd: directory, onlyFiles: true }),
		)
	).sort();
}

const NOTES_PLUGIN: Readonly<Record<string, string>> = {
	"package.json": JSON.stringify({
		name: "@acme/plugin-notes",
		version: "1.2.0",
		type: "module",
		workbench: {
			plugin: {
				name: "acme/notes",
				entry: "./src/plugin.ts",
				client: "./src/client/index.tsx",
				catalog: "./src/client/catalog.ts",
			},
		},
	}),
	"src/plugin.ts": `import { definePlugin } from "@workbench/sdk";

export default definePlugin({ manifest: { name: "acme/notes" } });
`,
	"src/client/catalog.ts": `import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({
	messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
});
`,
	"src/client/index.tsx": `import { defineClientPlugin } from "@workbench/sdk/client";
import { Button } from "@workbench/ui";
import catalog from "./catalog.ts";

function Notes() {
	return <section className="bg-primary p-4"><Button>Notes</Button></section>;
}

export default defineClientPlugin(catalog, { views: { notes: Notes } });
`,
};

describe("the build tool installed from the registry", () => {
	let registry: LocalRegistry;
	let monorepo: string;
	let installation: Run;

	beforeAll(async () => {
		const packed = await temporaryDirectory("workbench-packed-");
		const tarballs: PackedPackage[] = [];
		for (const name of ["sdk", "ui", "build"] as const)
			tarballs.push(await packPublishedPackage(name, packed));
		registry = await startLocalRegistry({
			workspaceRoot: WORKSPACE_ROOT,
			tarballs: tarballs.map(({ file }) => file),
		});
		monorepo = await temporaryDirectory("workbench-publisher-");
		await Bun.write(
			join(monorepo, "package.json"),
			JSON.stringify({
				name: "acme-plugins",
				private: true,
				workspaces: ["packages/*"],
				dependencies: {
					"@workbench/sdk": `npm:@cheety/workbench-sdk@^${await workspaceVersionOf("sdk")}`,
					"@workbench/ui": `npm:@cheety/workbench-ui@^${await workspaceVersionOf("ui")}`,
				},
				devDependencies: {
					"@cheety/workbench-build": `^${await workspaceVersionOf("build")}`,
				},
			}),
		);
		await Bun.write(
			join(monorepo, "bunfig.toml"),
			`[install]\nregistry = ${JSON.stringify(registry.url)}\n\n[install.scopes]\n"@cheety" = ${JSON.stringify(registry.url)}\n`,
		);
		for (const [path, content] of Object.entries(NOTES_PLUGIN))
			await Bun.write(join(monorepo, "packages", "notes", path), content);
		installation = await run(
			[
				process.execPath,
				"install",
				"--cache-dir",
				await temporaryDirectory("workbench-install-cache-"),
			],
			monorepo,
		);
	}, INSTALL_TIMEOUT_MS);

	afterAll(async () => {
		await registry?.stop();
	});

	test(
		"builds the plugins of a monorepo outside the workspace",
		async () => {
			const output = join(monorepo, "dist", "artifacts");

			const build = await run(
				[
					process.execPath,
					"x",
					"workbench-build",
					"--output",
					output,
					"--base-url",
					BASE_URL,
				],
				monorepo,
			);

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
		},
		INSTALL_TIMEOUT_MS,
	);

	test("ships the bundled CLI, the template and the README", async () => {
		expect(
			await filesBelow(
				join(monorepo, "node_modules", "@cheety", "workbench-build"),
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
		const store = await readdir(join(monorepo, "node_modules", ".bun"));

		expect(store.filter((entry) => entry.startsWith("@workbench+"))).toEqual(
			[],
		);
		expect(
			store.some((entry) => entry.startsWith("@cheety+workbench-sdk@")),
		).toBe(true);
	});

	test("installs the SDK as sources without its tests", async () => {
		const files = await filesBelow(
			join(monorepo, "node_modules", "@workbench", "sdk"),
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
