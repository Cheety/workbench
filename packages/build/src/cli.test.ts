import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	manualTimer,
	sourcesClientOf,
	startFakeSource,
} from "@workbench/core/testing";
import { z } from "zod";

const BUILD_TIMEOUT_MS = 120_000;

const CLI = join(import.meta.dir, "cli.ts");

const BASE_URL = "https://example.org/acme/plugins/releases/download/v1.2.0/";

const CLIENT_EXTERNALS = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"@workbench/ui",
	"@workbench/sdk/client",
];

const REACT_INTERNALS = "react.transitional.element";

const DESIGN_SYSTEM_INTERNALS = "inline-flex shrink-0 items-center";

const NOTES_MIGRATION = "create table notes (id text primary key);\n";

const artifactDescriptionSchema = z.object({
	format: z.literal(1),
	plugin: z.string(),
	version: z.string(),
	essential: z.boolean(),
	workbench: z.string().optional(),
	requires: z.record(z.string(), z.string()),
	optional: z.record(z.string(), z.string()),
	server: z.string(),
	migrations: z.array(z.string()),
	client: z
		.object({
			entry: z.string(),
			stylesheet: z.string(),
			catalog: z.string(),
		})
		.nullable(),
});

const sourceSchema = z.object({
	format: z.literal(1),
	publisher: z.string(),
	plugins: z.array(
		z.object({
			id: z.string(),
			version: z.string(),
			description: z.string().optional(),
			requires: z.record(z.string(), z.string()),
			optional: z.record(z.string(), z.string()),
			artifact: z.object({ url: z.string(), sha256: z.string() }),
		}),
	),
	signature: z.null(),
});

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

async function linkInstalledPackages(root: string): Promise<void> {
	const packages = join(import.meta.dir, "..", "..");
	const installed: Readonly<Record<string, string>> = {
		"@workbench/sdk": join(packages, "sdk"),
		"@workbench/ui": join(packages, "ui"),
		react: dirname(
			Bun.resolveSync("react/package.json", join(packages, "ui", "src")),
		),
		"react-dom": dirname(
			Bun.resolveSync(
				"react-dom/package.json",
				join(packages, "core", "src", "client"),
			),
		),
	};
	for (const [name, target] of Object.entries(installed)) {
		const link = join(root, "node_modules", name);
		await mkdir(dirname(link), { recursive: true });
		await symlink(await realpath(target), link, "dir");
	}
}

type PluginFiles = Readonly<Record<string, string>>;

async function writeMonorepo(
	plugins: Readonly<Record<string, PluginFiles>>,
): Promise<string> {
	const root = await temporaryDirectory("workbench-publisher-");
	await Bun.write(
		join(root, "package.json"),
		JSON.stringify({ name: "acme", private: true, workspaces: ["packages/*"] }),
	);
	await linkInstalledPackages(root);
	for (const [directory, files] of Object.entries(plugins))
		for (const [path, content] of Object.entries(files))
			await Bun.write(join(root, "packages", directory, path), content);
	return root;
}

function packageJson(
	packageName: string,
	version: string,
	plugin: Readonly<Record<string, string>>,
): string {
	return JSON.stringify({
		name: packageName,
		version,
		type: "module",
		workbench: { plugin },
	});
}

function describedPackageJson(
	packageName: string,
	version: string,
	description: string,
	plugin: Readonly<Record<string, string>>,
): string {
	return JSON.stringify({
		name: packageName,
		version,
		description,
		type: "module",
		workbench: { plugin },
	});
}

function notesPlugin(options: { readonly catalog: string }): PluginFiles {
	return {
		"package.json": describedPackageJson(
			"@acme/plugin-notes",
			"1.2.0",
			"Notes with a title and a body",
			{
				name: "acme/notes",
				entry: "./src/plugin.ts",
				migrations: "./migrations",
				client: "./src/client/index.tsx",
				catalog: "./src/client/catalog.ts",
			},
		),
		"migrations/0001_create_notes.sql": NOTES_MIGRATION,
		"src/plugin.ts": `import { DATABASE_CAPABILITY, definePlugin } from "@workbench/sdk";

// The server part never renders "bg-accent", so the stylesheet must not carry it.
export default definePlugin({
	manifest: {
		name: "acme/notes",
		essential: true,
		capabilities: [DATABASE_CAPABILITY],
	},
});
`,
		"src/client/catalog.ts": options.catalog,
		"src/client/index.tsx": `import { defineClientPlugin } from "@workbench/sdk/client";
import { Button } from "@workbench/ui";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Panel } from "../components/panel.tsx";
import catalog from "./catalog.ts";

function Notes() {
	const [count, setCount] = useState(0);
	return <section className="bg-primary p-4"><Button onClick={() => setCount(count + 1)}>{count}</Button>{createPortal(<Panel />, document.body)}</section>;
}

export default defineClientPlugin(catalog, { views: { notes: Notes } });
`,
		"src/components/panel.tsx": `export function Panel() {
	return <aside className="bg-secondary" />;
}
`,
	};
}

const VALID_NOTES_CATALOG = `import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({
	messages: {
		en: { notes: "Notes", unused: "Unused" },
		de: { notes: "Notizen", unused: "Ungenutzt" },
	},
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
});
`;

function tasksPlugin(options: {
	readonly manifestName: string;
	readonly pluginId?: string;
	readonly packageName?: string;
	readonly workbench?: string;
	readonly requires?: Readonly<Record<string, string>>;
	readonly optional?: Readonly<Record<string, string>>;
}): PluginFiles {
	return {
		"package.json": packageJson(
			options.packageName ?? "@acme/plugin-tasks",
			"0.3.1",
			{ name: options.pluginId ?? "acme/tasks", entry: "./src/plugin.ts" },
		),
		"src/plugin.ts": `import { definePlugin } from "@workbench/sdk";

export default definePlugin({ manifest: { name: ${JSON.stringify(options.manifestName)},${options.workbench === undefined ? "" : ` workbench: ${JSON.stringify(options.workbench)},`} requires: ${JSON.stringify(options.requires ?? {})}, optional: ${JSON.stringify(options.optional ?? {})} } });
`,
	};
}

type CliRun = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

function buildArguments(root: string, output: string): readonly string[] {
	return ["--repository", root, "--output", output, "--base-url", BASE_URL];
}

async function runCli(args: readonly string[]): Promise<CliRun> {
	const cli = Bun.spawn([process.execPath, CLI, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		cli.exited,
		new Response(cli.stdout).text(),
		new Response(cli.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

type Artifact = {
	readonly bytes: Uint8Array;
	readonly description: z.infer<typeof artifactDescriptionSchema>;
	readonly files: ReadonlyMap<string, string>;
	readonly directory: string;
};

async function readArtifact(
	root: string,
	output: string,
	name: string,
): Promise<Artifact> {
	const bytes = await Bun.file(join(output, name)).bytes();
	const archive = new Bun.Archive(bytes);
	const directory = join(root, "unpacked", name);
	await archive.extract(directory);
	const files = new Map<string, string>();
	for (const [path, file] of await archive.files())
		files.set(path, await file.text());
	const description = artifactDescriptionSchema.parse(
		JSON.parse(files.get("artifact.json") ?? "null"),
	);
	return { bytes, description, files, directory };
}

async function digestsOf(
	directory: string,
): Promise<Readonly<Record<string, string>>> {
	const digests: Record<string, string> = {};
	for (const name of await readdir(directory))
		digests[name] = new Bun.CryptoHasher("sha256")
			.update(await Bun.file(join(directory, name)).bytes())
			.digest("hex");
	return digests;
}

function bareImportsOf(code: string): readonly string[] {
	return new Bun.Transpiler({ loader: "js" })
		.scanImports(code)
		.map(({ path }) => path)
		.filter((path) => !path.startsWith("."));
}

describe("building the plugins of a monorepo", () => {
	let root = "";
	let output = "";
	let run: CliRun;
	let notes: Artifact;
	let tasks: Artifact;

	beforeAll(async () => {
		root = await writeMonorepo({
			"plugin-notes": notesPlugin({ catalog: VALID_NOTES_CATALOG }),
			"plugin-tasks": tasksPlugin({
				manifestName: "acme/tasks",
				workbench: "^0.1.0",
				requires: { "acme/notes": "^1.2.0" },
				optional: { "acme/tags": "^2.0.0" },
			}),
		});
		output = await temporaryDirectory("workbench-artifacts-");
		run = await runCli(buildArguments(root, output));
		expect(run).toMatchObject({ exitCode: 0 });
		notes = await readArtifact(root, output, "acme-notes-1.2.0.tar.gz");
		tasks = await readArtifact(root, output, "acme-tasks-0.3.1.tar.gz");
	}, BUILD_TIMEOUT_MS);

	test("writes one artifact per plugin next to the workbench-source.json", async () => {
		expect((await readdir(output)).sort()).toEqual([
			"acme-notes-1.2.0.tar.gz",
			"acme-tasks-0.3.1.tar.gz",
			"workbench-source.json",
		]);
	});

	test("describes plugin and version in each artifact", () => {
		expect(notes.description).toMatchObject({
			plugin: "acme/notes",
			version: "1.2.0",
		});
		expect(tasks.description).toMatchObject({
			plugin: "acme/tasks",
			version: "0.3.1",
			migrations: [],
			client: null,
		});
	});

	test("records in each artifact whether its manifest marks the plugin essential", () => {
		expect([notes.description.essential, tasks.description.essential]).toEqual([
			true,
			false,
		]);
	});

	test("records in each artifact the plugins its manifest requires", () => {
		expect([notes.description.requires, tasks.description.requires]).toEqual([
			{},
			{ "acme/notes": "^1.2.0" },
		]);
	});

	test("records in each artifact the plugins its manifest uses when present", () => {
		expect([notes.description.optional, tasks.description.optional]).toEqual([
			{},
			{ "acme/tags": "^2.0.0" },
		]);
	});

	test("records in an artifact the workbench range its manifest names and none where it names none", () => {
		expect([notes.description.workbench, tasks.description.workbench]).toEqual([
			undefined,
			"^0.1.0",
		]);
	});

	test("puts a server part into the artifact that exports the plugin definition", async () => {
		const server: unknown = await import(
			pathToFileURL(join(notes.directory, notes.description.server)).href
		);
		expect(server).toMatchObject({
			default: { manifest: { name: "acme/notes" } },
		});
	});

	test("puts the migrations into the artifact unchanged and in order", () => {
		expect(notes.description.migrations).toEqual([
			"migrations/0001_create_notes.sql",
		]);
		expect(notes.files.get("migrations/0001_create_notes.sql")).toBe(
			NOTES_MIGRATION,
		);
	});

	test("puts the catalog into the artifact as data, with the texts it names only", () => {
		const catalogPath = notes.description.client?.catalog ?? "";
		expect(JSON.parse(notes.files.get(catalogPath) ?? "null")).toEqual({
			messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
			views: [{ id: "notes", title: "notes", regions: ["main"] }],
			commands: [],
			contributions: [],
			settings: [],
			layout: false,
		});
	});

	test("puts the stylesheet of the plugin's own classes on the tokens of the design system into the artifact", () => {
		const stylesheet =
			notes.files.get(notes.description.client?.stylesheet ?? "") ?? "";
		expect(stylesheet).toContain(
			".bg-primary{background-color:var(--primary)}",
		);
		expect(stylesheet).toContain("@layer utilities");
		expect(stylesheet).not.toContain("--primary:");
		expect(stylesheet).not.toContain(".h-9{");
	});

	test("puts the classes of every module the client part imports into the stylesheet, and none of the server part", () => {
		const stylesheet =
			notes.files.get(notes.description.client?.stylesheet ?? "") ?? "";
		expect(stylesheet).toContain(
			".bg-secondary{background-color:var(--secondary)}",
		);
		expect(stylesheet).not.toContain(".bg-accent{");
	});

	test("imports React, React DOM, @workbench/ui and @workbench/sdk/client in the client chunks instead of bundling them", () => {
		const chunks = [...notes.files]
			.filter(([path]) => path.endsWith(".js") && path.startsWith("client/"))
			.map(([, code]) => code);
		const entry = notes.files.get(notes.description.client?.entry ?? "") ?? "";
		expect(chunks).toContain(entry);
		expect(new Set(chunks.flatMap(bareImportsOf))).toEqual(
			new Set(CLIENT_EXTERNALS),
		);
		for (const chunk of chunks) {
			expect(chunk).not.toContain(REACT_INTERNALS);
			expect(chunk).not.toContain(DESIGN_SYSTEM_INTERNALS);
		}
	});

	test("lists publisher, plugins, versions, descriptions, required and optional plugins, artifact URLs and matching digests in the workbench-source.json", async () => {
		const source = sourceSchema.parse(
			await Bun.file(join(output, "workbench-source.json")).json(),
		);
		const sha256 = (bytes: Uint8Array) =>
			new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		expect(source).toEqual({
			format: 1,
			publisher: "acme",
			plugins: [
				{
					id: "acme/notes",
					version: "1.2.0",
					description: "Notes with a title and a body",
					requires: {},
					optional: {},
					artifact: {
						url: `${BASE_URL}acme-notes-1.2.0.tar.gz`,
						sha256: sha256(notes.bytes),
					},
				},
				{
					id: "acme/tasks",
					version: "0.3.1",
					requires: { "acme/notes": "^1.2.0" },
					optional: { "acme/tags": "^2.0.0" },
					artifact: {
						url: `${BASE_URL}acme-tasks-0.3.1.tar.gz`,
						sha256: sha256(tasks.bytes),
					},
				},
			],
			signature: null,
		});
	});

	test("serves its output as a source the instance fetches byte for byte", async () => {
		const source = startFakeSource();
		await source.serveDirectory(output);
		const client = sourcesClientOf({
			fetch: (url, init) => fetch(url, init),
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: 1024 * 1024,
		});
		const sha256 = (bytes: Uint8Array) =>
			new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		const bytesAt = async (url: URL) =>
			new Uint8Array(await (await fetch(url)).arrayBuffer());
		try {
			const fetched = await client.fetchSource(
				source.urlOf("workbench-source.json"),
				null,
			);
			const served: readonly Uint8Array[] = [
				await bytesAt(source.urlOf("acme-notes-1.2.0.tar.gz")),
				await bytesAt(source.urlOf("acme-tasks-0.3.1.tar.gz")),
			];

			expect(fetched).toEqual({
				kind: "fetched",
				source: {
					publisher: "acme",
					plugins: [
						{
							id: "acme/notes",
							version: "1.2.0",
							description: "Notes with a title and a body",
							requires: {},
							optional: {},
							artifact: {
								url: `${BASE_URL}acme-notes-1.2.0.tar.gz`,
								sha256: sha256(notes.bytes),
							},
						},
						{
							id: "acme/tasks",
							version: "0.3.1",
							description: null,
							requires: { "acme/notes": "^1.2.0" },
							optional: { "acme/tags": "^2.0.0" },
							artifact: {
								url: `${BASE_URL}acme-tasks-0.3.1.tar.gz`,
								sha256: sha256(tasks.bytes),
							},
						},
					],
				},
			});
			expect(served).toEqual([notes.bytes, tasks.bytes]);
		} finally {
			await source.stop();
		}
	});

	test("packs no build time into an artifact", async () => {
		const modificationTimes = async ({ bytes }: Artifact) =>
			new Set(
				[...(await new Bun.Archive(bytes).files()).values()].map(
					({ lastModified }) => lastModified,
				),
			);

		expect(await modificationTimes(notes)).toEqual(new Set([0]));
		expect(await modificationTimes(tasks)).toEqual(new Set([0]));
	});

	test(
		"yields the same artifacts and workbench-source.json when the same monorepo is built again",
		async () => {
			const again = await temporaryDirectory("workbench-artifacts-");

			const rerun = await runCli(buildArguments(root, again));

			expect(rerun).toMatchObject({ exitCode: 0 });
			expect(await digestsOf(again)).toEqual(await digestsOf(output));
		},
		BUILD_TIMEOUT_MS,
	);
});

describe("a plugin package the build rejects", () => {
	test(
		"stops the build and names the package when its manifest is invalid",
		async () => {
			const root = await writeMonorepo({
				"plugin-notes": notesPlugin({ catalog: VALID_NOTES_CATALOG }),
				"plugin-tasks": tasksPlugin({ manifestName: "acme/chores" }),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'plugin package "@acme/plugin-tasks" has an invalid manifest: manifest.name "acme/chores" differs from the plugin ID "acme/tasks" that package.json declares',
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build and names the package when its manifest requires no plugin ID",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({
					manifestName: "acme/tasks",
					requires: { notes: "^1.2.0" },
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'plugin package "@acme/plugin-tasks" has an invalid manifest: manifest.requires names "notes", which is not a plugin ID',
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build and names the plugin when its catalog is invalid",
		async () => {
			const root = await writeMonorepo({
				"plugin-notes": notesPlugin({
					catalog: VALID_NOTES_CATALOG.replace(', regions: ["main"]', ""),
				}),
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain('the catalog of the plugin "acme/notes"');
			expect(run.stderr).toContain("views[0].regions");
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build and names the package when its plugin entry throws while loading",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": {
					...tasksPlugin({ manifestName: "acme/tasks" }),
					"src/plugin.ts": 'throw new Error("tasks entry exploded");\n',
				},
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'plugin package "@acme/plugin-tasks" has an invalid manifest: plugin entry failed to load',
			);
			expect(run.stderr).toContain("tasks entry exploded");
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build and names the plugin when its catalog throws while loading",
		async () => {
			const root = await writeMonorepo({
				"plugin-notes": notesPlugin({
					catalog: 'throw new Error("notes catalog exploded");\n',
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain('the catalog of the plugin "acme/notes"');
			expect(run.stderr).toContain("notes catalog exploded");
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test.each([
		{ malformation: "a string", declaration: "acme/tasks" },
		{
			malformation: "missing the entry",
			declaration: { name: "acme/tasks" },
		},
		{
			malformation: "an invalid plugin ID",
			declaration: { name: "tasks", entry: "./src/plugin.ts" },
		},
	])(
		"stops the build and names the package directory when workbench.plugin is $malformation",
		async ({ declaration }) => {
			const root = await writeMonorepo({
				"plugin-tasks": {
					...tasksPlugin({ manifestName: "acme/tasks" }),
					"package.json": JSON.stringify({
						name: "@acme/plugin-tasks",
						version: "0.3.1",
						type: "module",
						workbench: { plugin: declaration },
					}),
				},
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${join(root, "packages", "plugin-tasks")}: workbench.plugin must declare the plugin ID as "name"`,
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build when two plugin packages declare the same plugin",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "acme/tasks",
					packageName: "@acme/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'several plugin packages declare the plugin "acme/tasks": "@acme/plugin-chores", "@acme/plugin-tasks"',
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build when the plugins have different publishers",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "globex/chores",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'the plugins of one source must share a publisher, but they name "acme", "globex"',
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds only the plugins of the publisher that --publisher names",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "globex/chores",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"globex",
			]);

			expect(run.exitCode).toBe(0);
			expect((await readdir(output)).toSorted()).toEqual([
				"globex-chores-0.3.1.tar.gz",
				"workbench-source.json",
			]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build when no plugin package belongs to the publisher that --publisher names",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"globex",
			]);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`no plugin package of the publisher "globex" found in ${root}`,
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds the plugins of the publisher that --publisher names although a plugin package of another publisher is invalid",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "globex/errands",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"acme",
			]);

			expect(run.exitCode).toBe(0);
			expect((await readdir(output)).toSorted()).toEqual([
				"acme-tasks-0.3.1.tar.gz",
				"workbench-source.json",
			]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds the plugins of the publisher that --publisher names although a plugin package of another publisher declares its entry outside the package",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": {
					"package.json": packageJson("@globex/plugin-chores", "0.3.1", {
						name: "globex/chores",
						entry: "../plugin.ts",
					}),
				},
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"acme",
			]);

			expect(run.exitCode).toBe(0);
			expect((await readdir(output)).toSorted()).toEqual([
				"acme-tasks-0.3.1.tar.gz",
				"workbench-source.json",
			]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"builds the plugins of the publisher that --publisher names although two plugin packages of another publisher declare the same plugin",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "globex/chores",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-chores",
				}),
				"plugin-errands": tasksPlugin({
					manifestName: "globex/chores",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-errands",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"acme",
			]);

			expect(run.exitCode).toBe(0);
			expect((await readdir(output)).toSorted()).toEqual([
				"acme-tasks-0.3.1.tar.gz",
				"workbench-source.json",
			]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build when a plugin package of the publisher that --publisher names is invalid",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "globex/errands",
					pluginId: "globex/chores",
					packageName: "@globex/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"globex",
			]);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				'plugin package "@globex/plugin-chores" has an invalid manifest: manifest.name "globex/errands" differs from the plugin ID "globex/chores" that package.json declares',
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build that --publisher narrows when a plugin package names no publisher it can read",
		async () => {
			const root = await writeMonorepo({
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
				"plugin-chores": tasksPlugin({
					manifestName: "chores",
					pluginId: "chores",
					packageName: "@globex/plugin-chores",
				}),
			});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli([
				...buildArguments(root, output),
				"--publisher",
				"acme",
			]);

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`${join(root, "packages", "plugin-chores")}: workbench.plugin must declare the plugin ID as "name"`,
			);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"stops the build when the monorepo has no plugin package",
		async () => {
			const root = await writeMonorepo({});
			const output = await temporaryDirectory("workbench-artifacts-");

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(`no plugin package found in ${root}`);
			expect(await readdir(output)).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);
});

describe("an output directory the build cannot write completely", () => {
	test(
		"names the file it cannot write and leaves no partial file and the previous workbench-source.json in the output directory",
		async () => {
			const root = await writeMonorepo({
				"plugin-notes": notesPlugin({ catalog: VALID_NOTES_CATALOG }),
				"plugin-tasks": tasksPlugin({ manifestName: "acme/tasks" }),
			});
			const output = await temporaryDirectory("workbench-artifacts-");
			const blocked = join(output, "acme-tasks-0.3.1.tar.gz");
			await mkdir(join(blocked, "occupied"), { recursive: true });
			const previousSource = '{"format":1,"previous":true}\n';
			await Bun.write(join(output, "workbench-source.json"), previousSource);

			const run = await runCli(buildArguments(root, output));

			expect(run.exitCode).toBe(1);
			expect(run.stderr).toContain(
				`the artifacts could not be built:\n- ${blocked} cannot be written:`,
			);
			expect(await Bun.file(join(output, "workbench-source.json")).text()).toBe(
				previousSource,
			);
			expect(await readdir(blocked)).toEqual(["occupied"]);
			expect(
				(await readdir(output)).filter(
					(name) =>
						![
							"acme-notes-1.2.0.tar.gz",
							"acme-tasks-0.3.1.tar.gz",
							"workbench-source.json",
						].includes(name),
				),
			).toEqual([]);
		},
		BUILD_TIMEOUT_MS,
	);
});

describe("a call the build tool does not understand", () => {
	test.each([
		{ problem: "--base-url is missing", args: ["--output", "artifacts"] },
		{
			problem: '--base-url "ftp://example.org/" must be an http or https URL',
			args: ["--output", "artifacts", "--base-url", "ftp://example.org/"],
		},
		{ problem: "--output is missing", args: ["--base-url", BASE_URL] },
	])("exits with 2 and the usage when $problem", async ({ problem, args }) => {
		const run = await runCli(args);

		expect(run.exitCode).toBe(2);
		expect(run.stderr).toContain(problem);
		expect(run.stderr).toContain("usage: workbench-build");
	});
});
