import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { startLocalRegistry } from "./local-registry.ts";
import {
	type PackedPackage,
	packPublishedPackage,
	publishedNameOf,
	workspaceVersionOf,
} from "./published-packages.ts";

const WORKSPACE_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

const BASE_URL = "https://example.org/acme/plugins/releases/download/v1.2.0/";

export type CommandRun = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

/** The variables of a process environment by name. */
export type Environment = Readonly<Record<string, string | undefined>>;

export type ExampleMonorepo = {
	readonly directory: string;
	readonly output: string;
	readonly installation: CommandRun;
	readonly build: CommandRun;
	readonly remove: () => Promise<void>;
};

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

/**
 * Installs the build tool from `buildToolTarball` into an example monorepo of
 * plugins and builds it, running `bun install` and `workbench-build` with
 * `environment` and the directory of the running bun on the PATH.
 */
export async function buildExampleMonorepo(
	buildToolTarball: string,
	environment: Environment,
): Promise<ExampleMonorepo> {
	const scratch = await mkdtemp(join(tmpdir(), "workbench-example-"));
	const remove = () => rm(scratch, { recursive: true, force: true });
	try {
		const libraries: PackedPackage[] = [];
		for (const name of ["sdk", "ui"] as const)
			libraries.push(await packPublishedPackage(name, join(scratch, "packed")));
		const registry = await startLocalRegistry({
			workspaceRoot: WORKSPACE_ROOT,
			tarballs: [...libraries.map(({ file }) => file), buildToolTarball],
		});
		try {
			const directory = join(scratch, "monorepo");
			await writeMonorepo(directory, registry.url);
			const installation = await run(
				[
					process.execPath,
					"install",
					"--cache-dir",
					join(scratch, "install-cache"),
				],
				{ cwd: directory, environment },
			);
			const output = join(directory, "dist", "artifacts");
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
				{ cwd: directory, environment },
			);
			return { directory, output, installation, build, remove };
		} finally {
			await registry.stop();
		}
	} catch (error) {
		await remove();
		throw error;
	}
}

async function writeMonorepo(
	directory: string,
	registryUrl: string,
): Promise<void> {
	await Bun.write(
		join(directory, "package.json"),
		JSON.stringify({
			name: "acme-plugins",
			private: true,
			workspaces: ["packages/*"],
			dependencies: {
				"@workbench/sdk": `npm:${publishedNameOf("@workbench/sdk")}@^${await workspaceVersionOf("sdk")}`,
				"@workbench/ui": `npm:${publishedNameOf("@workbench/ui")}@^${await workspaceVersionOf("ui")}`,
			},
			devDependencies: {
				[publishedNameOf("@workbench/build")]:
					`^${await workspaceVersionOf("build")}`,
			},
		}),
	);
	await Bun.write(
		join(directory, "bunfig.toml"),
		`[install]\nregistry = ${JSON.stringify(registryUrl)}\n\n[install.scopes]\n"@cheety" = ${JSON.stringify(registryUrl)}\n`,
	);
	for (const [path, content] of Object.entries(NOTES_PLUGIN))
		await Bun.write(join(directory, "packages", "notes", path), content);
}

async function run(
	command: readonly string[],
	{
		cwd,
		environment,
	}: { readonly cwd: string; readonly environment: Environment },
): Promise<CommandRun> {
	const child = Bun.spawn([...command], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...environment,
			PATH: `${dirname(process.execPath)}:${environment.PATH ?? ""}`,
		},
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}
