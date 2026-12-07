import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { SOURCE_FILE } from "./built-in-sources.ts";
import { readPluginDeclaration } from "./plugin-discovery.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";
import { systemFailureReason } from "./system-error.ts";

/**
 * The build CLI of `@workbench/build`, run as a process: the build package
 * depends on core, so core importing it would close a cycle (ADR-0058).
 */
const BUILD_CLI = join(import.meta.dir, "..", "..", "build", "src", "cli.ts");

/**
 * The loader reads an artifact by the file name in its URL from the source
 * directory, so the base URL only has to be valid and never resolves.
 */
const BUILT_IN_BASE_URL = "https://built-in.workbench.invalid/";

const PROBLEM_LINE = /^- (.*)$/;

export class BuiltInSourceBuildError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`the built-in source could not be built: ${problems.join("; ")}`);
		this.name = "BuiltInSourceBuildError";
		this.problems = problems;
	}
}

export type BuiltInSourceBuildOptions = {
	/** The monorepo whose plugin packages below `packages/` the sources offer. */
	readonly repository: string;
	readonly sourcesDirectory: string;
};

/**
 * Builds the plugin packages of the repository into one source per
 * publisher, `<sourcesDirectory>/<publisher>/` with the artifacts and their
 * `workbench-source.json`, replacing the sources of an earlier build. A
 * source has one publisher, and a plugin package a developer creates in the
 * repository never has the publisher of the built-in plugins.
 * Throws BuiltInSourceBuildError with the problems the build reports.
 */
export async function buildBuiltInSource({
	repository,
	sourcesDirectory,
}: BuiltInSourceBuildOptions): Promise<void> {
	const publishers = await publishersIn(join(repository, "packages"));
	if (publishers.length === 0)
		throw new BuiltInSourceBuildError([
			`no plugin package found in ${repository}`,
		]);
	await removeBuiltSources(sourcesDirectory);
	for (const publisher of publishers)
		await buildSource(repository, join(sourcesDirectory, publisher), publisher);
}

async function publishersIn(
	packagesDirectory: string,
): Promise<readonly string[]> {
	const directories = await subdirectoriesOf(packagesDirectory);
	const publishers = new Set<string>();
	for (const directory of directories) {
		const read = await readPluginDeclaration(directory);
		if (read.kind === "declared")
			publishers.add(
				pluginIdParts(pluginId(read.declaration.pluginId)).publisher,
			);
	}
	return [...publishers].sort();
}

/** Only directories with a `workbench-source.json` are sources a build wrote; anything else stays. */
async function removeBuiltSources(sourcesDirectory: string): Promise<void> {
	for (const directory of await subdirectoriesOf(sourcesDirectory))
		if (await Bun.file(join(directory, SOURCE_FILE)).exists())
			await rm(directory, { recursive: true, force: true });
}

async function subdirectoriesOf(directory: string): Promise<readonly string[]> {
	try {
		const entries = await readdir(directory, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(directory, entry.name));
	} catch (error) {
		if (systemFailureReason(error) === "ENOENT") return [];
		throw error;
	}
}

async function buildSource(
	repository: string,
	outputDirectory: string,
	publisher: string,
): Promise<void> {
	const build = Bun.spawn(
		[
			process.execPath,
			BUILD_CLI,
			"--repository",
			repository,
			"--output",
			outputDirectory,
			"--base-url",
			BUILT_IN_BASE_URL,
			"--publisher",
			publisher,
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "pipe" },
	);
	const [exitCode, stderr] = await Promise.all([
		build.exited,
		new Response(build.stderr).text(),
	]);
	if (exitCode === 0) return;
	const problems = stderr
		.split("\n")
		.flatMap((line) => PROBLEM_LINE.exec(line)?.slice(1) ?? []);
	throw new BuiltInSourceBuildError(
		problems.length > 0
			? problems
			: [`the build exited with ${exitCode}: ${stderr.trim()}`],
	);
}
