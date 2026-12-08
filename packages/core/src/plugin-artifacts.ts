import {
	mkdir,
	mkdtemp,
	readdir,
	rename,
	rm,
	stat,
	symlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { BunFile } from "bun";
import { z } from "zod";
import {
	checkArtifactEntry,
	InvalidArtifactError,
	readArtifactArchive,
	UnsafeArtifactError,
} from "./artifact-archive.ts";
import {
	ARTIFACT_CLIENT_DIRECTORY,
	ARTIFACT_DESCRIPTION_FILE,
	ARTIFACT_FORMAT,
	type ArtifactDescription,
} from "./artifact-format.ts";
import {
	type ClientCatalogData,
	type PluginClient,
	shellCatalogOf,
} from "./client/client-catalog.ts";
import type { LoadFailure } from "./load-failures.ts";
import { migrationsInOrder } from "./migration-files.ts";
import type { PluginDiscovery, PluginPackage } from "./plugin-catalog.ts";
import { importDefault } from "./plugin-discovery.ts";
import { quote } from "./quote.ts";
import type { Migration } from "./schema-migrations.ts";
import { servedDirectoryClaims, servedPathOf } from "./served-plugin-files.ts";
import { systemFailureReason } from "./system-error.ts";

const CLIENT_DIRECTORY = `${ARTIFACT_CLIENT_DIRECTORY}/`;

const NODE_MODULES = "node_modules";

const EXTRACTING_PREFIX = ".extracting-";

const SDK_PACKAGE = "@workbench/sdk";

/** An artifact as the instance keeps it: the archive bytes and the SHA-256 digest they had when it was installed. */
export type StoredArtifact = {
	readonly pluginId: string;
	readonly version: string;
	readonly digest: string;
	readonly bytes: Uint8Array;
};

/** The plugins of loaded artifacts, offered to the kernel, the shell and the file server. */
export type LoadedPlugins = {
	readonly discovery: PluginDiscovery;
	readonly clients: ReadonlyMap<string, PluginClient>;
	readonly files: ReadonlyMap<string, BunFile>;
};

export type VerifiedArtifact = {
	readonly description: ArtifactDescription;
	readonly archive: ReadonlyMap<string, Uint8Array>;
	readonly catalog: ClientCatalogData | undefined;
};

const descriptionSchema = z.object({
	format: z.literal(ARTIFACT_FORMAT),
	plugin: z.string(),
	version: z.string(),
	essential: z.boolean(),
	server: z.string(),
	migrations: z.array(z.string()),
	client: z
		.object({ entry: z.string(), stylesheet: z.string(), catalog: z.string() })
		.nullable(),
}) satisfies z.ZodType<ArtifactDescription>;

export function sha256Of(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The file name an artifact of the plugin in the version carries, such as "acme-sample-1.2.0.tar.gz". */
export function artifactName(pluginId: string, version: string): string {
	return `${pluginId.replace("/", "-")}-${version}.tar.gz`;
}

/**
 * Reads the archive and its description and checks that it describes the plugin in the version.
 *
 * @throws {UnsafeArtifactError} when an entry could escape the directory it is extracted to
 * @throws {InvalidArtifactError} when the archive, its description or its catalog is not usable
 */
export function verifyArtifact(
	bytes: Uint8Array,
	expected: { readonly pluginId: string; readonly version: string },
): VerifiedArtifact {
	// Bytes read from Postgres need not be backed by a plain ArrayBuffer, which the archive reader takes.
	const archive = readArtifactArchive(Uint8Array.from(bytes));
	const description = describedArtifact(archive, expected);
	return { description, archive, catalog: catalogOf(archive, description) };
}

/**
 * Creates the cache directory and links the SDK the server parts of extracted artifacts import.
 *
 * @throws when the directory cannot be created or written
 */
export async function prepareArtifactCache(
	cacheDirectory: string,
): Promise<void> {
	await mkdir(cacheDirectory, { recursive: true });
	const link = join(cacheDirectory, NODE_MODULES, SDK_PACKAGE);
	await mkdir(dirname(link), { recursive: true });
	await rm(link, { recursive: true, force: true });
	await symlink(await sdkPackageRoot(), link, "dir");
}

/**
 * Extracts each artifact below its digest in the prepared cache, reusing an earlier extraction,
 * and drops every extraction whose digest is neither loaded nor among the retained ones, but
 * not one another instance sharing the cache is still writing. An artifact whose bytes no
 * longer match its digest, or that fails verification, is rejected; the others still load.
 */
export async function loadArtifacts(
	cacheDirectory: string,
	artifacts: readonly StoredArtifact[],
	retainedDigests: ReadonlySet<string>,
): Promise<LoadedPlugins> {
	const reads: ArtifactRead[] = [];
	for (const artifact of artifacts)
		reads.push(await readStoredArtifact(cacheDirectory, artifact));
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
	await dropUnnamed(
		cacheDirectory,
		new Set([...retainedDigests, ...extracted.map(({ digest }) => digest)]),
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
	cacheDirectory: string,
	artifact: StoredArtifact,
): Promise<ArtifactRead> {
	try {
		return {
			kind: "extracted",
			artifact: await extractArtifact(cacheDirectory, artifact),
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
	cacheDirectory: string,
	{ pluginId, version, digest, bytes }: StoredArtifact,
): Promise<ExtractedArtifact> {
	const actual = sha256Of(bytes);
	if (actual !== digest)
		throw new InvalidArtifactError(
			`its SHA-256 digest ${actual} is not the ${digest} recorded when it was installed`,
		);
	const { description, archive, catalog } = verifyArtifact(bytes, {
		pluginId,
		version,
	});
	const extracted = join(cacheDirectory, digest);
	await writeOnce(extracted, archive);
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
	);
	return {
		plugin: artifact.pluginPackage.pluginId,
		reason: error.reason,
		detail: `the artifact ${quote(artifact.pluginPackage.packageName)}: ${error.message}`,
	};
}

async function sdkPackageRoot(): Promise<string> {
	let directory = dirname(Bun.resolveSync(SDK_PACKAGE, import.meta.dir));
	while (!(await Bun.file(join(directory, "package.json")).exists())) {
		const parent = dirname(directory);
		if (parent === directory)
			throw new Error(`the package root of ${SDK_PACKAGE} cannot be found`);
		directory = parent;
	}
	return directory;
}

function describedArtifact(
	archive: ReadonlyMap<string, Uint8Array>,
	expected: { readonly pluginId: string; readonly version: string },
): ArtifactDescription {
	const parsed = descriptionSchema.safeParse(
		jsonIn(archive, ARTIFACT_DESCRIPTION_FILE),
	);
	if (!parsed.success)
		throw new InvalidArtifactError(
			`${ARTIFACT_DESCRIPTION_FILE} is no valid description: ${z.prettifyError(parsed.error)}`,
		);
	const description = parsed.data;
	if (
		description.plugin !== expected.pluginId ||
		description.version !== expected.version
	)
		throw new InvalidArtifactError(
			`${ARTIFACT_DESCRIPTION_FILE} describes ${quote(description.plugin)} ${description.version}, the source offers ${quote(expected.pluginId)} ${expected.version}`,
		);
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
		if (!archive.has(path))
			throw new InvalidArtifactError(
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
		throw new InvalidArtifactError(
			`${quote(served)} lies inside ${CLIENT_DIRECTORY}, which the browser can fetch`,
		);
	if (description.client === null) return description;
	const { entry, stylesheet } = description.client;
	if (!entry.startsWith(CLIENT_DIRECTORY))
		throw new InvalidArtifactError(
			`the client entry ${quote(entry)} lies outside ${CLIENT_DIRECTORY}`,
		);
	if (!stylesheet.startsWith(CLIENT_DIRECTORY))
		throw new InvalidArtifactError(
			`the stylesheet ${quote(stylesheet)} lies outside ${CLIENT_DIRECTORY}`,
		);
	return description;
}

function catalogOf(
	archive: ReadonlyMap<string, Uint8Array>,
	description: ArtifactDescription,
): ClientCatalogData | undefined {
	if (description.client === null) return undefined;
	const { catalog } = description.client;
	const checked = shellCatalogOf(jsonIn(archive, catalog));
	if (checked.catalog === undefined)
		throw new InvalidArtifactError(
			`the catalog ${quote(catalog)} is invalid: ${checked.problem}`,
		);
	return checked.catalog;
}

function clientOf(
	description: ArtifactDescription,
	catalog: ClientCatalogData | undefined,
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
	archive: ReadonlyMap<string, Uint8Array>,
	path: string,
): unknown {
	const bytes = archive.get(path);
	if (bytes === undefined)
		throw new InvalidArtifactError(`the archive lacks ${quote(path)}`);
	try {
		return JSON.parse(decoder.decode(bytes));
	} catch {
		throw new InvalidArtifactError(`${quote(path)} is not valid JSON`);
	}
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

async function writeOnce(
	extracted: string,
	archive: ReadonlyMap<string, Uint8Array>,
): Promise<void> {
	if (await isDirectory(extracted)) return;
	const staging = await mkdtemp(join(dirname(extracted), EXTRACTING_PREFIX));
	try {
		for (const [path, bytes] of archive) {
			await mkdir(dirname(join(staging, path)), { recursive: true });
			await Bun.write(join(staging, path), bytes);
		}
		await rename(staging, extracted);
	} catch (error) {
		await rm(staging, { recursive: true, force: true });
		if (!(await isDirectory(extracted))) throw error;
	}
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch (error) {
		if (systemFailureReason(error) === "ENOENT") return false;
		throw error;
	}
}

async function dropUnnamed(
	cacheDirectory: string,
	kept: ReadonlySet<string>,
): Promise<void> {
	for (const entry of await readdir(cacheDirectory))
		if (
			entry !== NODE_MODULES &&
			!entry.startsWith(EXTRACTING_PREFIX) &&
			!kept.has(entry)
		)
			await rm(join(cacheDirectory, entry), { recursive: true, force: true });
}
