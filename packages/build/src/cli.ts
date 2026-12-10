#!/usr/bin/env bun
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SOURCE_FILE } from "@workbench/core/artifact-format";
import { ArtifactBuildError, buildArtifacts } from "./artifact-build.ts";

const USAGE =
	"usage: workbench-build --output <directory> --base-url <url> [--repository <directory>] [--publisher <name>]";

const EXIT_PROBLEMS = 1;
const EXIT_USAGE = 2;

class UsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UsageError";
	}

	static causedBy(message: string, cause: unknown): UsageError {
		const error = new UsageError(message);
		Object.defineProperty(error, "cause", { value: cause });
		return error;
	}
}

type CliOptions = {
	readonly repository: string;
	readonly outputDirectory: string;
	readonly baseUrl: URL;
	readonly publisher: string | null;
};

function optionsOf(args: readonly string[]): CliOptions {
	let values: {
		repository?: string;
		output?: string;
		"base-url"?: string;
		publisher?: string;
	};
	try {
		({ values } = parseArgs({
			args: [...args],
			options: {
				repository: { type: "string", default: "." },
				output: { type: "string" },
				"base-url": { type: "string" },
				publisher: { type: "string" },
			},
			strict: true,
		}));
	} catch (error) {
		throw UsageError.causedBy(
			error instanceof Error ? error.message : String(error),
			error,
		);
	}
	if (values.output === undefined) throw new UsageError("--output is missing");
	if (values["base-url"] === undefined)
		throw new UsageError("--base-url is missing");
	return {
		repository: resolve(values.repository ?? "."),
		outputDirectory: resolve(values.output),
		baseUrl: baseUrlOf(values["base-url"]),
		publisher: values.publisher ?? null,
	};
}

function baseUrlOf(value: string): URL {
	if (!URL.canParse(value))
		throw new UsageError(`--base-url ${JSON.stringify(value)} is not a URL`);
	const url = new URL(value);
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new UsageError(
			`--base-url ${JSON.stringify(value)} must be an http or https URL`,
		);
	if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
	return url;
}

async function main(args: readonly string[]): Promise<number> {
	let options: CliOptions;
	try {
		options = optionsOf(args);
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		process.stderr.write(`${error.message}\n${USAGE}\n`);
		return EXIT_USAGE;
	}
	try {
		const source = await buildArtifacts(options);
		for (const plugin of source.plugins)
			process.stdout.write(
				`${plugin.id} ${plugin.version}: ${plugin.artifact.url}\n`,
			);
		process.stdout.write(`${join(options.outputDirectory, SOURCE_FILE)}\n`);
		return 0;
	} catch (error) {
		if (!(error instanceof ArtifactBuildError)) throw error;
		process.stderr.write(
			`the artifacts could not be built:\n${error.problems.map((problem) => `- ${problem}\n`).join("")}`,
		);
		return EXIT_PROBLEMS;
	}
}

process.exit(await main(Bun.argv.slice(2)));
