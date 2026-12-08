import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { SOURCE_FILE } from "./artifact-format.ts";
import { isStagingDirectory, stagingDirectoryOf } from "./built-in-sources.ts";
import {
	type PluginDeclarationRead,
	readPluginDeclaration,
} from "./plugin-discovery.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";
import { systemFailureReason } from "./system-error.ts";

const BUILD_CLI = join(import.meta.dir, "..", "..", "build", "src", "cli.ts");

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
	readonly repository: string;
	readonly sourcesDirectory: string;
};

export async function buildBuiltInSource({
	repository,
	sourcesDirectory,
}: BuiltInSourceBuildOptions): Promise<void> {
	const publishers = await publishersIn(join(repository, "packages"));
	if (publishers.length === 0)
		throw new BuiltInSourceBuildError([
			`no plugin package found in ${repository}`,
		]);
	await removeStagingDirectories(sourcesDirectory);
	const problems: string[] = [];
	for (const publisher of publishers) {
		try {
			await buildSource(repository, sourcesDirectory, publisher);
		} catch (error) {
			if (!(error instanceof BuiltInSourceBuildError)) throw error;
			problems.push(...error.problems);
		}
	}
	if (problems.length > 0) throw new BuiltInSourceBuildError(problems);
	await removeSourcesOfOtherPublishers(sourcesDirectory, publishers);
}

async function publishersIn(
	packagesDirectory: string,
): Promise<readonly string[]> {
	const directories = await subdirectoriesOf(packagesDirectory);
	const publishers = new Set<string>();
	for (const directory of directories) {
		const declaredId = declaredPluginIdOf(
			await readPluginDeclaration(directory),
		);
		if (declaredId !== null)
			publishers.add(pluginIdParts(pluginId(declaredId)).publisher);
	}
	return [...publishers].sort();
}

function declaredPluginIdOf(read: PluginDeclarationRead): string | null {
	switch (read.kind) {
		case "none":
			return null;
		case "unreadable":
			return read.pluginId;
		case "declared":
			return read.declaration.pluginId;
	}
}

async function removeSourcesOfOtherPublishers(
	sourcesDirectory: string,
	publishers: readonly string[],
): Promise<void> {
	const kept = new Set(
		publishers.map((publisher) => join(sourcesDirectory, publisher)),
	);
	for (const directory of await subdirectoriesOf(sourcesDirectory))
		if (
			!kept.has(directory) &&
			(await Bun.file(join(directory, SOURCE_FILE)).exists())
		)
			await rm(directory, { recursive: true, force: true });
}

async function removeStagingDirectories(
	sourcesDirectory: string,
): Promise<void> {
	for (const directory of await subdirectoriesOf(sourcesDirectory))
		if (isStagingDirectory(directory))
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
	sourcesDirectory: string,
	publisher: string,
): Promise<void> {
	const source = join(sourcesDirectory, publisher);
	const staging = stagingDirectoryOf(sourcesDirectory, publisher);
	try {
		await runBuild(repository, staging, publisher);
		await rm(source, { recursive: true, force: true });
		await rename(staging, source);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function runBuild(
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
