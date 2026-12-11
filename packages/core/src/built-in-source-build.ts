import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { SOURCE_FILE } from "./artifact-format.ts";
import {
	removeEndedStagingDirectories,
	stagingDirectoryOf,
} from "./built-in-sources.ts";
import { systemFailureReason } from "./failure-reason.ts";
import { type InstanceProcess, thisInstanceProcess } from "./plugin-cache.ts";
import {
	type PluginDeclarationRead,
	readPluginDeclaration,
} from "./plugin-discovery.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";

const BUILD_CLI = join(import.meta.dir, "..", "..", "build", "src", "cli.ts");

const BUILT_IN_BASE_URL = "https://built-in.workbench.invalid/";

const PROBLEM_LINE = /^- (.*)$/;

export type BuiltInSourceBuild =
	| { readonly built: true }
	| { readonly built: false; readonly problems: readonly string[] };

export type BuiltInSourceBuildOptions = {
	readonly repository: string;
	readonly sourcesDirectory: string;
};

export async function buildBuiltInSource({
	repository,
	sourcesDirectory,
}: BuiltInSourceBuildOptions): Promise<BuiltInSourceBuild> {
	const publishers = await publishersIn(join(repository, "packages"));
	if (publishers.length === 0)
		return {
			built: false,
			problems: [`no plugin package found in ${repository}`],
		};
	const builder = await thisInstanceProcess();
	await removeEndedStagingDirectories(sourcesDirectory, builder);
	const problems: string[] = [];
	for (const publisher of publishers) {
		const build = await buildSource(
			{ repository, sourcesDirectory },
			publisher,
			builder,
		);
		if (!build.built) problems.push(...build.problems);
	}
	if (problems.length > 0) return { built: false, problems };
	await removeSourcesOfOtherPublishers(sourcesDirectory, publishers);
	return { built: true };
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
	{ repository, sourcesDirectory }: BuiltInSourceBuildOptions,
	publisher: string,
	builder: InstanceProcess,
): Promise<BuiltInSourceBuild> {
	const source = join(sourcesDirectory, publisher);
	const staging = stagingDirectoryOf(sourcesDirectory, publisher, builder);
	try {
		const build = await runBuild(repository, staging, publisher);
		if (!build.built) return build;
		await rm(source, { recursive: true, force: true });
		await rename(staging, source);
		return build;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function runBuild(
	repository: string,
	outputDirectory: string,
	publisher: string,
): Promise<BuiltInSourceBuild> {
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
	if (exitCode === 0) return { built: true };
	const problems = stderr
		.split("\n")
		.flatMap((line) => PROBLEM_LINE.exec(line)?.slice(1) ?? []);
	return {
		built: false,
		problems:
			problems.length > 0
				? problems
				: [`the build exited with ${exitCode}: ${stderr.trim()}`],
	};
}
