import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BunFile } from "bun";
import { z } from "zod";
import {
	checkArtifactEntry,
	InvalidArtifactError,
	type InvalidArtifactProblem,
	readArtifactArchive,
	scanArtifactArchive,
	UnsafeArtifactError,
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

export type VerifiedArtifact = {
	readonly description: VerifiedDescription;
	readonly archive: ReadonlyMap<string, Uint8Array>;
	readonly catalog: ValidClientCatalog | undefined;
};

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

export function artifactName(pluginId: string, version: string): string {
	return `${pluginId.replace("/", "-")}-${version}.tar.gz`;
}

export async function verifyArtifact(
	bytes: Uint8Array,
	expected: { readonly pluginId: string; readonly version: string },
): Promise<VerifiedArtifact> {
	const archive = await readArtifactArchive(bytes);
	const scanned: ScannedArchive = { paths: archive, files: archive };
	const description = describedArtifact(scanned, expected);
	return { description, archive, catalog: catalogOf(scanned, description) };
}

export async function verifyArtifactDescription(
	bytes: Uint8Array,
	expected: { readonly pluginId: string; readonly version: string },
): Promise<VerifiedDescription> {
	const files = new Map<string, Uint8Array>();
	let catalogPath: string | null | undefined;
	const paths = await scanArtifactArchive(bytes, ({ path }) => {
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
	const scanned: ScannedArchive = { paths, files };
	const description = describedArtifact(scanned, expected);
	catalogOf(scanned, description);
	return description;
}

export async function migrationsInArtifact(
	bytes: Uint8Array,
	expected: { readonly pluginId: string; readonly version: string },
): Promise<readonly Migration[]> {
	const { description, archive } = await verifyArtifact(bytes, expected);
	return migrationsOf(archive, description);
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
	try {
		return {
			kind: "extracted",
			artifact: await extractArtifact(cache, artifact),
		};
	} catch (error) {
		if (
			!(error instanceof InvalidArtifactError) &&
			!(error instanceof UnsafeArtifactError)
		)
			throw error;
		return {
			kind: "rejected",
			failure: {
				plugin: artifact.pluginId,
				reason: error.reason,
				detail: `the artifact ${quote(artifactName(artifact.pluginId, artifact.version))}: ${error.message}`,
			},
		};
	}
}

async function extractArtifact(
	cache: ArtifactCache,
	{ pluginId, version, digest, bytes }: StoredArtifact,
): Promise<ExtractedArtifact> {
	const actual = sha256Of(bytes);
	if (actual !== digest)
		throw new InvalidArtifactError(
			`its SHA-256 digest ${actual} is not the ${digest} recorded when it was installed`,
			"malformed",
		);
	const { description, archive, catalog } = await verifyArtifact(bytes, {
		pluginId,
		version,
	});
	const extracted = join(cache.directory, digest);
	await writeArchive(extracted, archive);
	return {
		digest,
		pluginPackage: {
			packageName: artifactName(pluginId, version),
			pluginId,
			version: description.version,
			loadDefinition: () => importDefault(join(extracted, description.server)),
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
	const error = new InvalidArtifactError(
		`its client files would lie below ${quote(directory)}, where those of ${quote(holder.pluginPackage.pluginId)} lie`,
		"malformed",
	);
	return {
		plugin: artifact.pluginPackage.pluginId,
		reason: error.reason,
		detail: `the artifact ${quote(artifact.pluginPackage.packageName)}: ${error.message}`,
	};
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

function describedArtifact(
	archive: ScannedArchive,
	expected: { readonly pluginId: string; readonly version: string },
): VerifiedDescription {
	const parsed = descriptionSchema.safeParse(
		jsonIn(archive.files, ARTIFACT_DESCRIPTION_FILE, "malformed"),
	);
	if (!parsed.success)
		throw new InvalidArtifactError(
			`${ARTIFACT_DESCRIPTION_FILE} is no valid description: ${z.prettifyError(parsed.error)}`,
			"malformed",
		);
	const description = parsed.data;
	const mismatch = `${ARTIFACT_DESCRIPTION_FILE} describes ${quote(description.plugin)} ${description.version}, the source offers ${quote(expected.pluginId)} ${expected.version}`;
	if (description.plugin !== expected.pluginId)
		throw new InvalidArtifactError(mismatch, "name_mismatch");
	if (description.version !== expected.version)
		throw new InvalidArtifactError(mismatch, "version_mismatch");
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
		checkArtifactEntry({ path, kind: "file" });
		if (!archive.paths.has(path))
			throw new InvalidArtifactError(
				`${ARTIFACT_DESCRIPTION_FILE} names ${quote(path)}, which the archive lacks`,
				"malformed",
			);
	}
	const privateFiles = [
		description.server,
		...description.migrations,
		...(description.client === null ? [] : [description.client.catalog]),
	];
	const served = privateFiles.find((path) => path.startsWith(CLIENT_DIRECTORY));
	if (served !== undefined)
		throw new InvalidArtifactError(
			`${quote(served)} lies inside ${CLIENT_DIRECTORY}, which the browser can fetch`,
			"malformed",
		);
	if (description.client === null) return description;
	const { entry, stylesheet } = description.client;
	if (!entry.startsWith(CLIENT_DIRECTORY))
		throw new InvalidArtifactError(
			`the client entry ${quote(entry)} lies outside ${CLIENT_DIRECTORY}`,
			"malformed",
		);
	if (!stylesheet.startsWith(CLIENT_DIRECTORY))
		throw new InvalidArtifactError(
			`the stylesheet ${quote(stylesheet)} lies outside ${CLIENT_DIRECTORY}`,
			"malformed",
		);
	return description;
}

function catalogOf(
	archive: ScannedArchive,
	description: ArtifactDescription,
): ValidClientCatalog | undefined {
	if (description.client === null) return undefined;
	const { catalog } = description.client;
	const checked = checkClientCatalog(
		jsonIn(archive.files, catalog, "catalog_invalid"),
	);
	if (checked.catalog === undefined)
		throw new InvalidArtifactError(
			`the catalog ${quote(catalog)} is invalid: ${checked.problem}`,
			"catalog_invalid",
		);
	return checked.catalog;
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

function jsonIn(
	archive: Pick<ReadonlyMap<string, Uint8Array>, "get">,
	path: string,
	problem: InvalidArtifactProblem,
): unknown {
	const bytes = archive.get(path);
	if (bytes === undefined)
		throw new InvalidArtifactError(`the archive lacks ${quote(path)}`, problem);
	const json = parseJsonText(decoder.decode(bytes));
	if (!json.parsed)
		throw new InvalidArtifactError(`${quote(path)} is not valid JSON`, problem);
	return json.value;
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
