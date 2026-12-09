import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
	checkArtifactEntry,
	InvalidArtifactError,
	UnsafeArtifactError,
} from "./artifact-archive.ts";
import {
	SOURCE_FILE,
	SOURCE_FORMAT,
	type WorkbenchSource,
} from "./artifact-format.ts";
import type { UnreadablePackage } from "./discovered-plugins.ts";
import type { LoadFailure } from "./load-failures.ts";
import {
	type StoredArtifact,
	sha256Of,
	verifyArtifact,
} from "./plugin-artifacts.ts";
import {
	hasEnded,
	type InstanceProcess,
	ownerIn,
	ownerLabel,
	removeLeftDirectory,
} from "./plugin-cache.ts";
import { isPluginId } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import { systemFailureReason } from "./system-error.ts";

export type OfferedArtifact = StoredArtifact & { readonly essential: boolean };

export type BuiltInSourcesRead =
	| {
			readonly kind: "read";
			readonly offered: readonly OfferedArtifact[];
			readonly unreadable: readonly UnreadablePackage[];
			readonly rejected: readonly LoadFailure[];
	  }
	| { readonly kind: "missing" };

const sourceSchema = z.object({
	format: z.literal(SOURCE_FORMAT),
	publisher: z.string(),
	plugins: z.array(
		z.object({
			id: z.string().refine(isPluginId),
			version: z.string(),
			artifact: z.object({
				url: z.url(),
				sha256: z.string().regex(/^[0-9a-f]{64}$/),
			}),
		}),
	),
	signature: z.null(),
}) satisfies z.ZodType<WorkbenchSource>;

type Source = z.infer<typeof sourceSchema>;

type OfferedPlugin = Source["plugins"][number];

type ArtifactRead =
	| { readonly kind: "offered"; readonly artifact: OfferedArtifact }
	| { readonly kind: "rejected"; readonly failure: LoadFailure };

type SourceRead =
	| { readonly kind: "read"; readonly artifacts: readonly ArtifactRead[] }
	| { readonly kind: "unreadable"; readonly unreadable: UnreadablePackage };

const STAGING_PREFIX = ".";

const STAGING_SUFFIX = ".staging";

const STAGING_NAME = /^\.[^.]+\.(?<owner>.+)\.staging$/;

/**
 * The directory the build process `builder` fills with the source of
 * `publisher` before it replaces that source. A reader never takes it for a
 * source, so a build that crashed while filling it leaves the built-in
 * sources as they were; `removeEndedStagingDirectories` removes it once
 * `builder` has ended.
 */
export function stagingDirectoryOf(
	sourcesDirectory: string,
	publisher: string,
	builder: InstanceProcess,
): string {
	return join(
		sourcesDirectory,
		`${STAGING_PREFIX}${publisher}.${ownerLabel(builder)}${STAGING_SUFFIX}`,
	);
}

export function isStagingDirectory(directory: string): boolean {
	const name = basename(directory);
	return name.startsWith(STAGING_PREFIX) && name.endsWith(STAGING_SUFFIX);
}

/**
 * Removes the staging directories in `sourcesDirectory` whose build process
 * has ended as far as `observer` can tell, and those that name no build
 * process. Staging directories of builds still running stay, and so do those
 * this process may not remove.
 */
export async function removeEndedStagingDirectories(
	sourcesDirectory: string,
	observer: InstanceProcess,
): Promise<void> {
	for (const directory of (await subdirectoriesIn(sourcesDirectory)) ?? []) {
		if (!isStagingDirectory(directory)) continue;
		const label = STAGING_NAME.exec(basename(directory))?.groups?.owner;
		const builder = label === undefined ? null : ownerIn(label);
		if (builder === null || hasEnded(builder, observer))
			await removeLeftDirectory(directory);
	}
}

export async function readBuiltInSources(
	sourcesDirectory: string,
): Promise<BuiltInSourcesRead> {
	const directories = await subdirectoriesIn(sourcesDirectory);
	if (directories === null) return { kind: "missing" };
	const sources: SourceRead[] = [];
	for (const directory of directories)
		if (!isStagingDirectory(directory))
			sources.push(await readSource(directory));
	const artifacts = sources.flatMap((source) =>
		source.kind === "read" ? source.artifacts : [],
	);
	return {
		kind: "read",
		offered: artifacts.flatMap((read) =>
			read.kind === "offered" ? [read.artifact] : [],
		),
		unreadable: sources.flatMap((source) =>
			source.kind === "unreadable" ? [source.unreadable] : [],
		),
		rejected: artifacts.flatMap((read) =>
			read.kind === "rejected" ? [read.failure] : [],
		),
	};
}

async function subdirectoriesIn(
	sourcesDirectory: string,
): Promise<readonly string[] | null> {
	try {
		const entries = await readdir(sourcesDirectory, { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(sourcesDirectory, entry.name))
			.sort();
	} catch (error) {
		if (systemFailureReason(error) === "ENOENT") return null;
		throw error;
	}
}

async function readSource(directory: string): Promise<SourceRead> {
	const parsed = await parseSource(directory);
	if (parsed.kind === "unparsable")
		return {
			kind: "unreadable",
			unreadable: { directory, problem: `${SOURCE_FILE} ${parsed.problem}` },
		};
	const { source } = parsed;
	const artifacts: ArtifactRead[] = [];
	for (const plugin of source.plugins)
		artifacts.push(await readArtifact({ directory, source, plugin }));
	return { kind: "read", artifacts };
}

type SourceParse =
	| { readonly kind: "parsed"; readonly source: Source }
	| { readonly kind: "unparsable"; readonly problem: string };

async function parseSource(directory: string): Promise<SourceParse> {
	let json: unknown;
	try {
		json = await Bun.file(join(directory, SOURCE_FILE)).json();
	} catch (error) {
		return {
			kind: "unparsable",
			problem:
				error instanceof SyntaxError
					? "is not valid JSON"
					: `cannot be read (${systemFailureReason(error)})`,
		};
	}
	const parsed = sourceSchema.safeParse(json);
	return parsed.success
		? { kind: "parsed", source: parsed.data }
		: {
				kind: "unparsable",
				problem: `is not a valid source: ${z.prettifyError(parsed.error)}`,
			};
}

type ArtifactOffer = {
	readonly directory: string;
	readonly source: Source;
	readonly plugin: OfferedPlugin;
};

async function readArtifact(offer: ArtifactOffer): Promise<ArtifactRead> {
	const { url } = offer.plugin.artifact;
	const named = artifactFileName(url);
	if (named.kind === "undecodable")
		return rejected(
			offer,
			url,
			new InvalidArtifactError("its URL names a file that cannot be decoded"),
		);
	try {
		return {
			kind: "offered",
			artifact: await offeredArtifact(offer, named.fileName),
		};
	} catch (error) {
		if (
			!(error instanceof InvalidArtifactError) &&
			!(error instanceof UnsafeArtifactError)
		)
			throw error;
		return rejected(offer, named.fileName, error);
	}
}

type ArtifactFileName =
	| { readonly kind: "named"; readonly fileName: string }
	| { readonly kind: "undecodable" };

function artifactFileName(url: string): ArtifactFileName {
	try {
		return {
			kind: "named",
			fileName: basename(decodeURIComponent(new URL(url).pathname)),
		};
	} catch (error) {
		if (!(error instanceof URIError)) throw error;
		return { kind: "undecodable" };
	}
}

function rejected(
	{ source, plugin }: ArtifactOffer,
	shown: string,
	error: InvalidArtifactError | UnsafeArtifactError,
): ArtifactRead {
	return {
		kind: "rejected",
		failure: {
			plugin: plugin.id,
			reason: error.reason,
			detail: `the artifact ${quote(shown)} of the source ${quote(source.publisher)}: ${error.message}`,
		},
	};
}

async function offeredArtifact(
	{ directory, source, plugin }: ArtifactOffer,
	fileName: string,
): Promise<OfferedArtifact> {
	if (!plugin.id.startsWith(`${source.publisher}/`))
		throw new InvalidArtifactError(
			`the source of the publisher ${quote(source.publisher)} offers the plugin ${quote(plugin.id)}`,
		);
	checkArtifactEntry({ path: fileName, kind: "file" });
	const bytes = await artifactBytes(join(directory, fileName));
	const digest = sha256Of(bytes);
	if (digest !== plugin.artifact.sha256)
		throw new InvalidArtifactError(
			`its SHA-256 digest ${digest} is not the ${plugin.artifact.sha256} the source names`,
		);
	const { description } = verifyArtifact(bytes, {
		pluginId: plugin.id,
		version: plugin.version,
	});
	return {
		pluginId: plugin.id,
		version: plugin.version,
		digest,
		essential: description.essential,
		bytes,
	};
}

async function artifactBytes(file: string): Promise<Uint8Array<ArrayBuffer>> {
	try {
		return await Bun.file(file).bytes();
	} catch (error) {
		throw new InvalidArtifactError(
			systemFailureReason(error) === "ENOENT"
				? "the file is missing in the source directory"
				: `the file cannot be read (${systemFailureReason(error)})`,
		);
	}
}
