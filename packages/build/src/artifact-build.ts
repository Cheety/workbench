import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
	type CheckedPluginPackage,
	checkPluginPackage,
} from "@workbench/core/plugin-package-check";
import { reproducibleTarball } from "./tarball.ts";

/** Bumped only when an instance can no longer read artifacts of the previous format. */
export const ARTIFACT_FORMAT = 1;

export const ARTIFACT_DESCRIPTION_FILE = "artifact.json";

export const SOURCE_FORMAT = 1;

export const SOURCE_FILE = "workbench-source.json";

/** What the instance provides to every server part; the server part imports it instead of bundling it. */
const SERVER_EXTERNALS = ["@workbench/sdk"];

/**
 * What the shell provides to every client chunk, so all plugins share one React and one design
 * system. Bun keeps the subpaths of a named package external too (`react/jsx-runtime`).
 */
const CLIENT_EXTERNALS = [
	"react",
	"react-dom",
	"@workbench/ui",
	"@workbench/sdk/client",
];

const SERVER_DIRECTORY = "server";
const CLIENT_DIRECTORY = "client";
const MIGRATIONS_DIRECTORY = "migrations";
const CATALOG_FILE = "catalog.json";
const STYLESHEET_NAME = "styles";
const ASSET_NAME = "[name]-[hash].[ext]";

const DESIGN_SYSTEM_TOKENS = Bun.resolveSync(
	"@workbench/ui/theme.css",
	import.meta.dir,
);

const TAILWIND_THEME = Bun.resolveSync(
	"tailwindcss/theme.css",
	dirname(DESIGN_SYSTEM_TOKENS),
);

const TAILWIND_CLI = join(
	dirname(Bun.resolveSync("@tailwindcss/cli/package.json", import.meta.dir)),
	"dist",
	"index.mjs",
);

/** The description an artifact carries in `artifact.json`; paths are relative to the artifact's root. */
export type ArtifactDescription = {
	readonly format: typeof ARTIFACT_FORMAT;
	readonly plugin: string;
	readonly version: string;
	readonly server: string;
	/** In the order the kernel applies them. */
	readonly migrations: readonly string[];
	readonly client: {
		readonly entry: string;
		readonly stylesheet: string;
		readonly catalog: string;
	} | null;
};

/** The `workbench-source.json` of a publisher. */
export type WorkbenchSource = {
	readonly format: typeof SOURCE_FORMAT;
	readonly publisher: string;
	readonly plugins: readonly SourcePlugin[];
	/** Reserved for a signature over the source; always `null` until an ADR defines it. */
	readonly signature: null;
};

export type SourcePlugin = {
	readonly id: string;
	readonly version: string;
	readonly artifact: {
		readonly url: string;
		/** Lowercase hex SHA-256 of the artifact file. */
		readonly sha256: string;
	};
};

export class ArtifactBuildError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`the artifacts could not be built: ${problems.join("; ")}`);
		this.name = "ArtifactBuildError";
		this.problems = problems;
	}
}

export type ArtifactBuildOptions = {
	/** Root of the monorepo; its `package.json` names the workspaces to search. */
	readonly repository: string;
	readonly outputDirectory: string;
	/** Where the artifacts will be published; each artifact URL is its file name resolved against it. */
	readonly baseUrl: URL;
};

/**
 * Builds every plugin package of the monorepo into an artifact and writes the artifacts and the
 * `workbench-source.json` into the output directory. Writes nothing if a plugin package is invalid
 * or a part fails to build; throws `ArtifactBuildError` naming every problem then.
 */
export async function buildArtifacts(
	options: ArtifactBuildOptions,
): Promise<WorkbenchSource> {
	const plugins = await checkedPluginsOf(options.repository);
	const publisher = publisherOf(plugins);
	const staging = await mkdtemp(join(tmpdir(), "workbench-artifacts-"));
	try {
		const artifacts = [];
		for (const plugin of plugins)
			artifacts.push(
				await buildArtifact(plugin, join(staging, plugin.pluginId)),
			);
		await mkdir(options.outputDirectory, { recursive: true });
		const sourcePlugins = [];
		for (const { plugin, bytes } of artifacts) {
			const fileName = artifactFileName(plugin);
			await Bun.write(join(options.outputDirectory, fileName), bytes);
			sourcePlugins.push({
				id: plugin.pluginId,
				version: plugin.version,
				artifact: {
					url: new URL(fileName, options.baseUrl).href,
					sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
				},
			});
		}
		const source: WorkbenchSource = {
			format: SOURCE_FORMAT,
			publisher,
			plugins: sourcePlugins,
			signature: null,
		};
		await Bun.write(
			join(options.outputDirectory, SOURCE_FILE),
			`${JSON.stringify(source, null, "\t")}\n`,
		);
		return source;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function checkedPluginsOf(
	repository: string,
): Promise<readonly CheckedPluginPackage[]> {
	const checks = await Promise.all(
		(await packageRootsOf(repository)).map(checkPluginPackage),
	);
	const problems: string[] = [];
	const plugins: CheckedPluginPackage[] = [];
	for (const check of checks) {
		if (check.kind === "invalid") problems.push(...check.problems);
		if (check.kind === "plugin") plugins.push(check.pluginPackage);
	}
	for (const [pluginId, declaring] of Map.groupBy(
		plugins,
		(plugin) => plugin.pluginId,
	))
		if (declaring.length > 1)
			problems.push(
				`several plugin packages declare the plugin ${JSON.stringify(pluginId)}: ${declaring.map(({ packageName }) => JSON.stringify(packageName)).join(", ")}`,
			);
	if (problems.length === 0 && plugins.length === 0)
		problems.push(`no plugin package found in ${repository}`);
	if (problems.length > 0) throw new ArtifactBuildError(problems);
	return plugins.toSorted((left, right) =>
		left.pluginId < right.pluginId ? -1 : 1,
	);
}

async function packageRootsOf(repository: string): Promise<readonly string[]> {
	const root = resolve(repository);
	const packageJson: unknown = await Bun.file(join(root, "package.json"))
		.json()
		.catch((error: unknown) => {
			throw new ArtifactBuildError([
				`${join(root, "package.json")} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
			]);
		});
	const roots = new Set([root]);
	for (const pattern of workspacePatternsOf(packageJson))
		for await (const file of new Bun.Glob(`${pattern}/package.json`).scan({
			cwd: root,
			onlyFiles: true,
		}))
			if (!file.split(/[\\/]/).includes("node_modules"))
				roots.add(dirname(join(root, file)));
	return [...roots].sort();
}

function workspacePatternsOf(packageJson: unknown): readonly string[] {
	if (typeof packageJson !== "object" || packageJson === null) return [];
	const workspaces =
		"workspaces" in packageJson ? packageJson.workspaces : undefined;
	const patterns =
		typeof workspaces === "object" &&
		workspaces !== null &&
		"packages" in workspaces
			? workspaces.packages
			: workspaces;
	return Array.isArray(patterns)
		? patterns.filter(
				(pattern): pattern is string =>
					typeof pattern === "string" && !pattern.startsWith("!"),
			)
		: [];
}

function publisherOf(plugins: readonly CheckedPluginPackage[]): string {
	const publishers = [...new Set(plugins.map(({ publisher }) => publisher))];
	const [publisher, ...others] = publishers;
	if (publisher === undefined || others.length > 0)
		throw new ArtifactBuildError([
			`the plugins of one source must share a publisher, but they name ${publishers.map((name) => JSON.stringify(name)).join(", ")}`,
		]);
	return publisher;
}

function artifactFileName({ pluginId, version }: CheckedPluginPackage): string {
	return `${pluginId.replace("/", "-")}-${version}.tar.gz`;
}

type BuiltArtifact = {
	readonly plugin: CheckedPluginPackage;
	readonly bytes: Uint8Array;
};

async function buildArtifact(
	plugin: CheckedPluginPackage,
	directory: string,
): Promise<BuiltArtifact> {
	const server = await bundleServer(plugin, directory);
	const migrations = await writeMigrations(plugin, directory);
	const client = await buildClient(plugin, directory);
	const description: ArtifactDescription = {
		format: ARTIFACT_FORMAT,
		plugin: plugin.pluginId,
		version: plugin.version,
		server,
		migrations,
		client,
	};
	await Bun.write(
		join(directory, ARTIFACT_DESCRIPTION_FILE),
		`${JSON.stringify(description, null, "\t")}\n`,
	);
	return { plugin, bytes: await archiveOf(directory) };
}

async function bundleServer(
	plugin: CheckedPluginPackage,
	directory: string,
): Promise<string> {
	const { entry } = await bundle(plugin, directory, {
		entrypoints: [plugin.entry],
		outdir: join(directory, SERVER_DIRECTORY),
		target: "bun",
		format: "esm",
		splitting: true,
		external: SERVER_EXTERNALS,
		naming: { entry: "[name].[ext]", chunk: ASSET_NAME, asset: ASSET_NAME },
		throw: false,
	});
	return entry;
}

async function writeMigrations(
	{ migrations }: CheckedPluginPackage,
	directory: string,
): Promise<readonly string[]> {
	const paths = [];
	for (const { name, sql } of migrations) {
		const path = `${MIGRATIONS_DIRECTORY}/${name}`;
		await Bun.write(join(directory, path), sql);
		paths.push(path);
	}
	return paths;
}

async function buildClient(
	plugin: CheckedPluginPackage,
	directory: string,
): Promise<ArtifactDescription["client"]> {
	if (plugin.client === undefined) return null;
	const { entry, sources } = await bundle(plugin, directory, {
		entrypoints: [plugin.client.entry],
		outdir: join(directory, CLIENT_DIRECTORY),
		target: "browser",
		format: "esm",
		splitting: true,
		minify: true,
		external: CLIENT_EXTERNALS,
		naming: { entry: ASSET_NAME, chunk: ASSET_NAME, asset: ASSET_NAME },
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		throw: false,
	});
	const stylesheet = await buildStylesheet(plugin.pluginId, sources, directory);
	await Bun.write(
		join(directory, CATALOG_FILE),
		JSON.stringify(plugin.client.catalog),
	);
	return { entry, stylesheet, catalog: CATALOG_FILE };
}

type Bundle = {
	/** Path of the output of the entry point, relative to the artifact's root. */
	readonly entry: string;
	/** Absolute paths of the bundled modules of the plugin package itself, without its dependencies. */
	readonly sources: readonly string[];
};

async function bundle(
	plugin: CheckedPluginPackage,
	directory: string,
	config: Bun.BuildConfig & { readonly outdir: string },
): Promise<Bundle> {
	const build = await Bun.build({ ...config, metafile: true });
	if (!build.success)
		throw new ArtifactBuildError(
			build.logs.map((log) => problemOf(plugin.pluginId, String(log))),
		);
	const entry = build.outputs.find(({ kind }) => kind === "entry-point");
	if (entry === undefined)
		throw new ArtifactBuildError([
			problemOf(
				plugin.pluginId,
				`the bundle of ${config.entrypoints.join(", ")} has no entry point`,
			),
		]);
	return {
		entry: artifactPath(directory, entry.path),
		sources: await sourcesOf(plugin.root, build.metafile?.inputs ?? {}),
	};
}

/** Bun names the inputs relative to the working directory, packages linked into the workspace by their real path. */
async function sourcesOf(
	packageRoot: string,
	inputs: Readonly<Record<string, unknown>>,
): Promise<readonly string[]> {
	const root = `${await realpath(packageRoot)}${sep}`;
	return Object.keys(inputs)
		.map((input) => resolve(input))
		.filter(
			(input) =>
				input.startsWith(root) &&
				!relative(root, input).split(sep).includes("node_modules"),
		);
}

function problemOf(pluginId: string, problem: string): string {
	return `plugin ${JSON.stringify(pluginId)}: ${problem}`;
}

/**
 * Generates the utilities of the classes in the modules the client part bundles, never those of the
 * server part or of `@workbench/ui`. The tokens and the theme of `@workbench/ui` are imported as
 * reference: the shell's stylesheet defines them once for all plugins.
 */
async function buildStylesheet(
	pluginId: string,
	sources: readonly string[],
	directory: string,
): Promise<string> {
	const input = join(directory, `${STYLESHEET_NAME}.input.css`);
	const output = join(directory, `${STYLESHEET_NAME}.css`);
	await Bun.write(
		input,
		[
			`@import ${JSON.stringify(TAILWIND_THEME)} reference;`,
			`@import ${JSON.stringify(DESIGN_SYSTEM_TOKENS)} reference;`,
			"@layer utilities {",
			"\t@tailwind utilities source(none);",
			"}",
			...sources.map((source) => `@source ${JSON.stringify(source)};`),
			"",
		].join("\n"),
	);
	const tailwind = Bun.spawn(
		[
			process.execPath,
			TAILWIND_CLI,
			"--input",
			input,
			"--output",
			output,
			"--minify",
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stderr] = await Promise.all([
		tailwind.exited,
		new Response(tailwind.stderr).text(),
	]);
	if (exitCode !== 0)
		throw new ArtifactBuildError([
			problemOf(pluginId, `tailwindcss exited with ${exitCode}: ${stderr}`),
		]);
	const content = await Bun.file(output).bytes();
	await rm(input);
	await rm(output);
	const path = `${CLIENT_DIRECTORY}/${STYLESHEET_NAME}-${Bun.hash(content).toString(36)}.css`;
	await Bun.write(join(directory, path), content);
	return path;
}

function artifactPath(directory: string, file: string): string {
	return relative(directory, file).split(/[\\/]/).join("/");
}

async function archiveOf(directory: string): Promise<Uint8Array> {
	const files = new Map<string, Uint8Array>();
	for await (const path of new Bun.Glob("**/*").scan({
		cwd: directory,
		onlyFiles: true,
	}))
		files.set(
			artifactPath(directory, join(directory, path)),
			await Bun.file(join(directory, path)).bytes(),
		);
	return reproducibleTarball(files);
}
