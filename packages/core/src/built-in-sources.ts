import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
	ARTIFACT_REJECTION_REASONS,
	type ArtifactRejection,
	artifactEntryProblem,
	invalidArtifact,
	unsafeArtifact,
} from "./artifact-archive.ts";
import {
	SOURCE_FILE,
	SOURCE_FORMAT,
	sha256Digest,
	type WorkbenchSource,
} from "./artifact-format.ts";
import type { UnreadablePackage } from "./discovered-plugins.ts";
import { systemFailureReason } from "./failure-reason.ts";
import type { LoadFailure } from "./load-failures.ts";
import {
	type StoredArtifact,
	sha256Of,
	verifyArtifactDescription,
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
				sha256: sha256Digest,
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

function isStagingDirectory(directory: string): boolean {
	const name = basename(directory);
	return name.startsWith(STAGING_PREFIX) && name.endsWith(STAGING_SUFFIX);
}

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
	switch (named.kind) {
		case "undecodable":
			return rejected(
				offer,
				url,
				invalidArtifact(
					"malformed",
					"its URL names a file that cannot be decoded",
				),
			);
		case "named":
			break;
	}
	const offered = await offeredArtifact(offer, named.fileName);
	switch (offered.kind) {
		case "offered":
			return offered;
		case "invalid":
		case "unsafe":
			return rejected(offer, named.fileName, offered);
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
	rejection: ArtifactRejection,
): ArtifactRead {
	return {
		kind: "rejected",
		failure: {
			plugin: plugin.id,
			reason: ARTIFACT_REJECTION_REASONS[rejection.kind],
			detail: `the artifact ${quote(shown)} of the source ${quote(source.publisher)}: ${rejection.message}`,
		},
	};
}

type OfferedArtifactCheck =
	| { readonly kind: "offered"; readonly artifact: OfferedArtifact }
	| ArtifactRejection;

async function offeredArtifact(
	{ directory, source, plugin }: ArtifactOffer,
	fileName: string,
): Promise<OfferedArtifactCheck> {
	if (!plugin.id.startsWith(`${source.publisher}/`))
		return invalidArtifact(
			"malformed",
			`the source of the publisher ${quote(source.publisher)} offers the plugin ${quote(plugin.id)}`,
		);
	const unsafe = artifactEntryProblem({ path: fileName, kind: "file" });
	if (unsafe !== null) return unsafeArtifact(unsafe);
	const read = await artifactBytes(join(directory, fileName));
	if (read.kind !== "read") return read;
	const { bytes } = read;
	const digest = sha256Of(bytes);
	if (digest !== plugin.artifact.sha256)
		return invalidArtifact(
			"malformed",
			`its SHA-256 digest ${digest} is not the ${plugin.artifact.sha256} the source names`,
		);
	const verification = await verifyArtifactDescription(bytes, {
		pluginId: plugin.id,
		version: plugin.version,
	});
	if (verification.kind !== "verified") return verification;
	return {
		kind: "offered",
		artifact: {
			pluginId: plugin.id,
			version: plugin.version,
			digest,
			essential: verification.description.essential,
			bytes,
		},
	};
}

type ArtifactBytes =
	| { readonly kind: "read"; readonly bytes: Uint8Array<ArrayBuffer> }
	| ArtifactRejection;

async function artifactBytes(file: string): Promise<ArtifactBytes> {
	try {
		return { kind: "read", bytes: await Bun.file(file).bytes() };
	} catch (error) {
		return invalidArtifact(
			"malformed",
			systemFailureReason(error) === "ENOENT"
				? "the file is missing in the source directory"
				: `the file cannot be read (${systemFailureReason(error)})`,
		);
	}
}
