import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BunFile } from "bun";
import { z } from "zod";
import {
	ARTIFACT_REJECTION_REASONS,
	type ArchiveEntrySelector,
	type ArtifactRejection,
	artifactEntryProblem,
	type InvalidArtifactProblem,
	invalidArtifact,
	readArtifactArchive,
	rejectionOfThrown,
	scanArtifactArchive,
	unsafeArtifact,
} from "./artifact-archive.ts";
import {
	ARTIFACT_CLIENT_DIRECTORY,
	ARTIFACT_DESCRIPTION_FILE,
	ARTIFACT_FORMAT,
	type ArtifactDescription,
} from "./artifact-format.ts";
import {
	checkClientCatalog,
	type PluginClient,
	type ValidClientCatalog,
} from "./client/client-catalog.ts";
import type { PluginDiscovery, PluginPackage } from "./discovered-plugins.ts";
import { parseJsonText } from "./json-text.ts";
import type { LoadFailure } from "./load-failures.ts";
import { type Migration, migrationsInOrder } from "./migration-files.ts";
import type { ArtifactCache } from "./plugin-cache.ts";
import { importDefault } from "./plugin-discovery.ts";
import { isPluginId } from "./plugin-id.ts";
import { isSemVerRange } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";
import { servedDirectoryClaims, servedPathOf } from "./served-plugin-files.ts";

const CLIENT_DIRECTORY = `${ARTIFACT_CLIENT_DIRECTORY}/`;

export type StoredArtifact = {
	readonly pluginId: string;
	readonly version: string;
	readonly digest: string;
	readonly bytes: Uint8Array;
};

export type LoadedPlugins = {
	readonly discovery: PluginDiscovery;
	readonly clients: ReadonlyMap<string, PluginClient>;
	readonly files: ReadonlyMap<string, BunFile>;
};

type VerifiedArtifact = {
	readonly description: VerifiedDescription;
	readonly archive: ReadonlyMap<string, Uint8Array>;
	readonly catalog: ValidClientCatalog | undefined;
};

type ArtifactVerification =
	| { readonly kind: "verified"; readonly artifact: VerifiedArtifact }
	| ArtifactRejection;

/** The outcome of verifyArtifactDescription. */
export type DescriptionVerification =
	| { readonly kind: "verified"; readonly description: VerifiedDescription }
	| ArtifactRejection;

/** The outcome of migrationsInArtifact. */
export type MigrationsVerification =
	| { readonly kind: "verified"; readonly migrations: readonly Migration[] }
	| ArtifactRejection;

const pluginRangesSchema = z.record(
	z.string().refine(isPluginId, "Not a plugin ID such as workbench/reference"),
	z.string().refine(isSemVerRange, "Not a SemVer range such as ^1.2.0"),
);

const descriptionSchema = z.object({
	format: z.literal(ARTIFACT_FORMAT),
	plugin: z.string(),
	version: z.string(),
	essential: z.boolean(),
	workbench: z
		.string()
		.refine(isSemVerRange, "Not a SemVer range such as ^1.2.0")
		.exactOptional(),
	requires: pluginRangesSchema.exactOptional(),
	optional: pluginRangesSchema.exactOptional(),
	server: z.string(),
	migrations: z.array(z.string()),
	client: z
		.object({ entry: z.string(), stylesheet: z.string(), catalog: z.string() })
		.nullable(),
}) satisfies z.ZodType<ArtifactDescription>;

/** An ArtifactDescription whose plugin IDs and ranges verifyArtifact has checked. */
export type VerifiedDescription = z.infer<typeof descriptionSchema>;

export function sha256Of(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function artifactName(pluginId: string, version: string): string {
	return `${pluginId.replace("/", "-")}-${version}.tar.gz`;
}

type ExpectedArtifact = {
	readonly pluginId: string;
	readonly version: string;
};

async function verifyArtifact(
	bytes: Uint8Array,
	expected: ExpectedArtifact,
): Promise<ArtifactVerification> {
	const read = await archiveOf(bytes);
	if (read.kind !== "read") return read;
	const { archive } = read;
	const contents = checkedContents(
		{ paths: archive, files: archive },
		expected,
	);
	if (contents.kind !== "verified") return contents;
	const { description, catalog } = contents;
	return { kind: "verified", artifact: { description, archive, catalog } };
}

type ArchiveRead =
	| { readonly kind: "read"; readonly archive: ReadonlyMap<string, Uint8Array> }
	| ArtifactRejection;

async function archiveOf(bytes: Uint8Array): Promise<ArchiveRead> {
	try {
		return { kind: "read", archive: await readArtifactArchive(bytes) };
	} catch (error) {
		return rejectionOfThrown(error);
	}
}

/**
 * Checks the description and the client catalog of an artifact without
 * unpacking its other files.
 */
export async function verifyArtifactDescription(
	bytes: Uint8Array,
	expected: ExpectedArtifact,
): Promise<DescriptionVerification> {
	const files = new Map<string, Uint8Array>();
	let catalogPath: string | null | undefined;
	const scan = await pathsOf(bytes, ({ path }) => {
		if (path.startsWith(CLIENT_DIRECTORY)) return null;
		if (path === ARTIFACT_DESCRIPTION_FILE) {
			return (content) => {
				files.set(path, content);
				catalogPath = catalogPathInDescription(content);
				for (const buffered of [...files.keys()]) {
					if (
						buffered !== ARTIFACT_DESCRIPTION_FILE &&
						buffered !== catalogPath
					)
						files.delete(buffered);
				}
			};
		}
		if (catalogPath === undefined || path === catalogPath) {
			return (content) => {
				files.set(path, content);
			};
		}
		return null;
	});
	if (scan.kind !== "scanned") return scan;
	const contents = checkedContents({ paths: scan.paths, files }, expected);
	if (contents.kind !== "verified") return contents;
	return { kind: "verified", description: contents.description };
}

type ArchiveScan =
	| { readonly kind: "scanned"; readonly paths: ReadonlySet<string> }
	| ArtifactRejection;

async function pathsOf(
	bytes: Uint8Array,
	onFile: ArchiveEntrySelector,
): Promise<ArchiveScan> {
	try {
		return { kind: "scanned", paths: await scanArtifactArchive(bytes, onFile) };
	} catch (error) {
		return rejectionOfThrown(error);
	}
}

export async function migrationsInArtifact(
	bytes: Uint8Array,
	expected: ExpectedArtifact,
): Promise<MigrationsVerification> {
	const verification = await verifyArtifact(bytes, expected);
	switch (verification.kind) {
		case "invalid":
		case "unsafe":
			return verification;
		case "verified": {
			const { archive, description } = verification.artifact;
			return {
				kind: "verified",
				migrations: migrationsOf(archive, description),
			};
		}
	}
}

export async function loadArtifacts(
	cache: ArtifactCache,
	artifacts: readonly StoredArtifact[],
): Promise<LoadedPlugins> {
	const reads: ArtifactRead[] = [];
	for (const artifact of artifacts)
		reads.push(await readStoredArtifact(cache, artifact));
	const claims = servedDirectoryClaims(
		reads.flatMap((read) =>
			read.kind === "extracted"
				? [
						{
							...read.artifact,
							servesFiles: read.artifact.client !== undefined,
						},
					]
				: [],
		),
	);
	const extracted = claims.flatMap((claim) =>
		claim.kind === "claimed" ? [claim.artifact] : [],
	);
	return {
		discovery: {
			packages: extracted.map(({ pluginPackage }) => pluginPackage),
			unreadable: [],
			rejected: [
				...reads.flatMap((read) =>
					read.kind === "rejected" ? [read.failure] : [],
				),
				...claims.flatMap((claim) =>
					claim.kind === "collides" ? [collisionFailure(claim)] : [],
				),
			],
		},
		clients: new Map(
			extracted.flatMap(({ pluginPackage, client }) =>
				client === undefined ? [] : [[pluginPackage.pluginId, client]],
			),
		),
		files: new Map(extracted.flatMap(({ files }) => [...files])),
	};
}

type ExtractedArtifact = {
	readonly digest: string;
	readonly pluginPackage: PluginPackage;
	readonly client: PluginClient | undefined;
	readonly files: ReadonlyMap<string, BunFile>;
};

type ArtifactRead =
	| { readonly kind: "extracted"; readonly artifact: ExtractedArtifact }
	| { readonly kind: "rejected"; readonly failure: LoadFailure };

async function readStoredArtifact(
	cache: ArtifactCache,
	artifact: StoredArtifact,
): Promise<ArtifactRead> {
	const extraction = await extractArtifact(cache, artifact);
	switch (extraction.kind) {
		case "extracted":
			return extraction;
		case "invalid":
		case "unsafe":
			return {
				kind: "rejected",
				failure: rejectedArtifactFailure(
					artifact.pluginId,
					artifactName(artifact.pluginId, artifact.version),
					extraction,
				),
			};
	}
}

function rejectedArtifactFailure(
	plugin: string,
	shownArtifact: string,
	rejection: ArtifactRejection,
): LoadFailure {
	return {
		plugin,
		reason: ARTIFACT_REJECTION_REASONS[rejection.kind],
		detail: `the artifact ${quote(shownArtifact)}: ${rejection.message}`,
	};
}

type ArtifactExtraction =
	| { readonly kind: "extracted"; readonly artifact: ExtractedArtifact }
	| ArtifactRejection;

async function extractArtifact(
	cache: ArtifactCache,
	{ pluginId, version, digest, bytes }: StoredArtifact,
): Promise<ArtifactExtraction> {
	const actual = sha256Of(bytes);
	if (actual !== digest)
		return invalidArtifact(
			"malformed",
			`its SHA-256 digest ${actual} is not the ${digest} recorded when it was installed`,
		);
	const verification = await verifyArtifact(bytes, { pluginId, version });
	if (verification.kind !== "verified") return verification;
	const { description, archive, catalog } = verification.artifact;
	const extracted = join(cache.directory, digest);
	await writeArchive(extracted, archive);
	return {
		kind: "extracted",
		artifact: {
			digest,
			pluginPackage: {
				packageName: artifactName(pluginId, version),
				pluginId,
				version: description.version,
				loadDefinition: () =>
					importDefault(join(extracted, description.server)),
				...(description.migrations.length === 0
					? {}
					: { loadMigrations: async () => migrationsOf(archive, description) }),
			},
			client: clientOf(description, catalog, digest),
			files: new Map(
				servedPaths(archive, description).map((path) => [
					servedPathOf(digest, belowClient(path)),
					Bun.file(join(extracted, path)),
				]),
			),
		},
	};
}

function collisionFailure({
	artifact,
	holder,
	directory,
}: {
	readonly artifact: ExtractedArtifact;
	readonly holder: ExtractedArtifact;
	readonly directory: string;
}): LoadFailure {
	return rejectedArtifactFailure(
		artifact.pluginPackage.pluginId,
		artifact.pluginPackage.packageName,
		invalidArtifact(
			"malformed",
			`its client files would lie below ${quote(directory)}, where those of ${quote(holder.pluginPackage.pluginId)} lie`,
		),
	);
}

type ScannedArchive = {
	readonly paths: Pick<ReadonlySet<string>, "has">;
	readonly files: Pick<ReadonlyMap<string, Uint8Array>, "get">;
};

function catalogPathInDescription(content: Uint8Array): string | null {
	const json = parseJsonText(decoder.decode(content));
	if (!json.parsed) return null;
	const parsed = descriptionSchema.safeParse(json.value);
	return parsed.success ? (parsed.data.client?.catalog ?? null) : null;
}

type CheckedContents =
	| {
			readonly kind: "verified";
			readonly description: VerifiedDescription;
			readonly catalog: ValidClientCatalog | undefined;
	  }
	| ArtifactRejection;

function checkedContents(
	archive: ScannedArchive,
	expected: ExpectedArtifact,
): CheckedContents {
	const described = describedArtifact(archive, expected);
	if (described.kind !== "verified") return described;
	const { description } = described;
	const catalog = catalogOf(archive, description);
	if (catalog.kind !== "verified") return catalog;
	return { kind: "verified", description, catalog: catalog.catalog };
}

type DescribedArtifact =
	| { readonly kind: "verified"; readonly description: VerifiedDescription }
	| ArtifactRejection;

function describedArtifact(
	archive: ScannedArchive,
	expected: ExpectedArtifact,
): DescribedArtifact {
	const json = jsonIn(archive.files, ARTIFACT_DESCRIPTION_FILE, "malformed");
	if (json.kind !== "parsed") return json;
	const parsed = descriptionSchema.safeParse(json.value);
	if (!parsed.success)
		return invalidArtifact(
			"malformed",
			`${ARTIFACT_DESCRIPTION_FILE} is no valid description: ${z.prettifyError(parsed.error)}`,
		);
	const description = parsed.data;
	const mismatch = `${ARTIFACT_DESCRIPTION_FILE} describes ${quote(description.plugin)} ${description.version}, the source offers ${quote(expected.pluginId)} ${expected.version}`;
	if (description.plugin !== expected.pluginId)
		return invalidArtifact("name_mismatch", mismatch);
	if (description.version !== expected.version)
		return invalidArtifact("version_mismatch", mismatch);
	const named = [
		description.server,
		...description.migrations,
		...(description.client === null
			? []
			: [
					description.client.entry,
					description.client.stylesheet,
					description.client.catalog,
				]),
	];
	for (const path of named) {
		const unsafe = artifactEntryProblem({ path, kind: "file" });
		if (unsafe !== null) return unsafeArtifact(unsafe);
		if (!archive.paths.has(path))
			return invalidArtifact(
				"malformed",
				`${ARTIFACT_DESCRIPTION_FILE} names ${quote(path)}, which the archive lacks`,
			);
	}
	const privateFiles = [
		description.server,
		...description.migrations,
		...(description.client === null ? [] : [description.client.catalog]),
	];
	const served = privateFiles.find((path) => path.startsWith(CLIENT_DIRECTORY));
	if (served !== undefined)
		return invalidArtifact(
			"malformed",
			`${quote(served)} lies inside ${CLIENT_DIRECTORY}, which the browser can fetch`,
		);
	if (description.client === null) return { kind: "verified", description };
	const { entry, stylesheet } = description.client;
	if (!entry.startsWith(CLIENT_DIRECTORY))
		return invalidArtifact(
			"malformed",
			`the client entry ${quote(entry)} lies outside ${CLIENT_DIRECTORY}`,
		);
	if (!stylesheet.startsWith(CLIENT_DIRECTORY))
		return invalidArtifact(
			"malformed",
			`the stylesheet ${quote(stylesheet)} lies outside ${CLIENT_DIRECTORY}`,
		);
	return { kind: "verified", description };
}

type CatalogCheck =
	| {
			readonly kind: "verified";
			readonly catalog: ValidClientCatalog | undefined;
	  }
	| ArtifactRejection;

function catalogOf(
	archive: ScannedArchive,
	description: ArtifactDescription,
): CatalogCheck {
	if (description.client === null)
		return { kind: "verified", catalog: undefined };
	const { catalog } = description.client;
	const json = jsonIn(archive.files, catalog, "catalog_invalid");
	if (json.kind !== "parsed") return json;
	const checked = checkClientCatalog(json.value);
	if (checked.catalog === undefined)
		return invalidArtifact(
			"catalog_invalid",
			`the catalog ${quote(catalog)} is invalid: ${checked.problem}`,
		);
	return { kind: "verified", catalog: checked.catalog };
}

function clientOf(
	description: ArtifactDescription,
	catalog: ValidClientCatalog | undefined,
	digest: string,
): PluginClient | undefined {
	if (description.client === null || catalog === undefined) return undefined;
	const { entry, stylesheet } = description.client;
	return {
		catalog,
		chunk: servedPathOf(digest, belowClient(entry)),
		stylesheet: servedPathOf(digest, belowClient(stylesheet)),
	};
}

function belowClient(path: string): string {
	return path.slice(CLIENT_DIRECTORY.length);
}

function servedPaths(
	archive: ReadonlyMap<string, Uint8Array>,
	description: ArtifactDescription,
): readonly string[] {
	if (description.client === null) return [];
	return [...archive.keys()].filter((path) =>
		path.startsWith(CLIENT_DIRECTORY),
	);
}

const decoder = new TextDecoder();

type JsonInArchive =
	| { readonly kind: "parsed"; readonly value: unknown }
	| ArtifactRejection;

function jsonIn(
	archive: Pick<ReadonlyMap<string, Uint8Array>, "get">,
	path: string,
	problem: InvalidArtifactProblem,
): JsonInArchive {
	const bytes = archive.get(path);
	if (bytes === undefined)
		return invalidArtifact(problem, `the archive lacks ${quote(path)}`);
	const json = parseJsonText(decoder.decode(bytes));
	if (!json.parsed)
		return invalidArtifact(problem, `${quote(path)} is not valid JSON`);
	return { kind: "parsed", value: json.value };
}

function migrationsOf(
	archive: ReadonlyMap<string, Uint8Array>,
	description: ArtifactDescription,
): readonly Migration[] {
	return migrationsInOrder(
		description.migrations.map((path) => ({
			name: basename(path),
			sql: decoder.decode(archive.get(path)),
		})),
	);
}

async function writeArchive(
	extracted: string,
	archive: ReadonlyMap<string, Uint8Array>,
): Promise<void> {
	await rm(extracted, { recursive: true, force: true });
	for (const [path, bytes] of archive) {
		await mkdir(dirname(join(extracted, path)), { recursive: true });
		await Bun.write(join(extracted, path), bytes);
	}
}
