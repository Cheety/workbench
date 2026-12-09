import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
	ARTIFACT_CLIENT_DIRECTORY,
	ARTIFACT_DESCRIPTION_FILE,
	ARTIFACT_FORMAT,
	type ArtifactDescription,
	SOURCE_FILE,
	SOURCE_FORMAT,
	type WorkbenchSource,
} from "@workbench/core/artifact-format";
import {
	type CheckedPluginPackage,
	checkPluginPackage,
} from "@workbench/core/plugin-package-check";
import { SHARED_CLIENT_MODULES } from "@workbench/core/shared-client-modules";
import { reproducibleTarball } from "./tarball.ts";

const SERVER_EXTERNALS = ["@workbench/sdk"];

const SERVER_DIRECTORY = "server";
const MIGRATIONS_DIRECTORY = "migrations";
const CATALOG_FILE = "catalog.json";
const STYLESHEET_NAME = "styles";
const ASSET_NAME = "[name]-[hash].[ext]";
const OUTPUT_STAGING_PREFIX = ".workbench-build-";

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

export class ArtifactBuildError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`the artifacts could not be built: ${problems.join("; ")}`);
		this.name = "ArtifactBuildError";
		this.problems = problems;
	}
}

export type ArtifactBuildOptions = {
	readonly repository: string;
	readonly outputDirectory: string;
	readonly baseUrl: URL;
	readonly publisher: string | null;
};

export async function buildArtifacts(
	options: ArtifactBuildOptions,
): Promise<WorkbenchSource> {
	const plugins = await pluginsToBuild(options);
	const publisher = publisherOf(plugins);
	const staging = await mkdtemp(join(tmpdir(), "workbench-artifacts-"));
	try {
		const artifacts = [];
		for (const plugin of plugins)
			artifacts.push(
				await buildArtifact(plugin, join(staging, plugin.pluginId)),
			);
		const source: WorkbenchSource = {
			format: SOURCE_FORMAT,
			publisher,
			plugins: artifacts.map(({ plugin, bytes }) => ({
				id: plugin.pluginId,
				version: plugin.version,
				...(plugin.description === null
					? {}
					: { description: plugin.description }),
				requires: plugin.requires,
				optional: plugin.optional,
				artifact: {
					url: new URL(artifactFileName(plugin), options.baseUrl).href,
					sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
				},
			})),
			signature: null,
		};
		await writeOutputFiles(options.outputDirectory, [
			...artifacts.map(({ plugin, bytes }) => ({
				name: artifactFileName(plugin),
				content: bytes,
			})),
			{
				name: SOURCE_FILE,
				content: `${JSON.stringify(source, null, "\t")}\n`,
			},
		]);
		return source;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

type OutputFile = {
	readonly name: string;
	readonly content: Uint8Array | string;
};

// Every file is written in full to a staging directory on the same file
// system and only then renamed into place, so a failed build never leaves a
// partial file under a final name. workbench-source.json comes last, so it
// never names an artifact that is not in place.
async function writeOutputFiles(
	directory: string,
	files: readonly OutputFile[],
): Promise<void> {
	const staging = await writing(directory, async () => {
		await mkdir(directory, { recursive: true });
		return mkdtemp(join(directory, OUTPUT_STAGING_PREFIX));
	});
	try {
		for (const { name, content } of files)
			await writing(join(directory, name), () =>
				Bun.write(join(staging, name), content),
			);
		for (const { name } of files)
			await writing(join(directory, name), () =>
				rename(join(staging, name), join(directory, name)),
			);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function writing<Result>(
	path: string,
	write: () => Promise<Result>,
): Promise<Result> {
	try {
		return await write();
	} catch (error) {
		throw new ArtifactBuildError([
			`${path} cannot be written: ${error instanceof Error ? error.message : String(error)}`,
		]);
	}
}

async function pluginsToBuild({
	repository,
	publisher,
}: ArtifactBuildOptions): Promise<readonly CheckedPluginPackage[]> {
	const checks = await Promise.all(
		(await packageRootsOf(repository)).map(checkPluginPackage),
	);
	const problems: string[] = [];
	const plugins: CheckedPluginPackage[] = [];
	for (const check of checks) {
		if (check.kind === "invalid" && belongsToBuild(check.publisher, publisher))
			problems.push(...check.problems);
		if (check.kind === "plugin") plugins.push(check.pluginPackage);
	}
	const built = plugins.filter((plugin) =>
		belongsToBuild(plugin.publisher, publisher),
	);
	for (const [pluginId, declaring] of Map.groupBy(
		built,
		(plugin) => plugin.pluginId,
	))
		if (declaring.length > 1)
			problems.push(
				`several plugin packages declare the plugin ${JSON.stringify(pluginId)}: ${declaring.map(({ packageName }) => JSON.stringify(packageName)).join(", ")}`,
			);
	if (problems.length === 0 && plugins.length === 0)
		problems.push(`no plugin package found in ${repository}`);
	else if (problems.length === 0 && built.length === 0)
		problems.push(
			`no plugin package of the publisher ${JSON.stringify(publisher)} found in ${repository}`,
		);
	if (problems.length > 0) throw new ArtifactBuildError(problems);
	return built.toSorted((left, right) =>
		left.pluginId < right.pluginId ? -1 : 1,
	);
}

// A package whose publisher cannot be read may be one of the publisher the
// build narrows to, so it belongs to every build.
function belongsToBuild(
	packagePublisher: string | null,
	builtPublisher: string | null,
): boolean {
	return (
		builtPublisher === null ||
		packagePublisher === null ||
		packagePublisher === builtPublisher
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
		essential: plugin.essential,
		...(plugin.workbench === null ? {} : { workbench: plugin.workbench }),
		requires: plugin.requires,
		optional: plugin.optional,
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
		outdir: join(directory, ARTIFACT_CLIENT_DIRECTORY),
		target: "browser",
		format: "esm",
		splitting: true,
		minify: true,
		external: [...SHARED_CLIENT_MODULES],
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
	readonly entry: string;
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
	const path = `${ARTIFACT_CLIENT_DIRECTORY}/${STYLESHEET_NAME}-${Bun.hash(content).toString(36)}.css`;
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
