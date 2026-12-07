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
	SOURCE_FILE,
	SOURCE_FORMAT,
	type WorkbenchSource,
} from "./artifact-format.ts";
import { type PluginClient, shellCatalogOf } from "./client/client-catalog.ts";
import type { LoadFailure } from "./load-failures.ts";
import { migrationsInOrder } from "./migration-files.ts";
import type {
	PluginDiscovery,
	PluginPackage,
	UnreadablePackage,
} from "./plugin-catalog.ts";
import { importDefault } from "./plugin-discovery.ts";
import { isPluginId } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import type { Migration } from "./schema-migrations.ts";
import { servedDirectoryClaims, servedPathOf } from "./served-plugin-files.ts";
import { systemFailureReason } from "./system-error.ts";

const CLIENT_DIRECTORY = `${ARTIFACT_CLIENT_DIRECTORY}/`;

const NODE_MODULES = "node_modules";

const EXTRACTING_PREFIX = ".extracting-";

const SDK_PACKAGE = "@workbench/sdk";

export type BuiltInPlugins = {
	readonly discovery: PluginDiscovery;
	/** The client parts by plugin ID. */
	readonly clients: ReadonlyMap<string, PluginClient>;
	/** The servable client files by URL path, each below `PLUGIN_FILES_PATH_PREFIX`. */
	readonly files: ReadonlyMap<string, BunFile>;
};

export type BuiltInSourcesConfig = {
	/** Holds one directory per source with its `workbench-source.json` and artifacts. */
	readonly sourcesDirectory: string;
	/** Writable; holds the extracted artifacts, one directory per SHA-256 digest. */
	readonly cacheDirectory: string;
};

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

const descriptionSchema = z.object({
	format: z.literal(ARTIFACT_FORMAT),
	plugin: z.string(),
	version: z.string(),
	server: z.string(),
	migrations: z.array(z.string()),
	client: z
		.object({ entry: z.string(), stylesheet: z.string(), catalog: z.string() })
		.nullable(),
}) satisfies z.ZodType<ArtifactDescription>;

type Description = z.infer<typeof descriptionSchema>;

type ExtractedArtifact = {
	readonly digest: string;
	readonly pluginPackage: PluginPackage;
	readonly client: PluginClient | undefined;
	readonly files: ReadonlyMap<string, BunFile>;
};

type ArtifactRead =
	| { readonly kind: "extracted"; readonly artifact: ExtractedArtifact }
	| { readonly kind: "rejected"; readonly failure: LoadFailure };

type SourceRead =
	| { readonly kind: "read"; readonly artifacts: readonly ArtifactRead[] }
	| { readonly kind: "unreadable"; readonly unreadable: UnreadablePackage };

/** The outcome of loading the built-in sources; `missing` when their directory does not exist. */
export type BuiltInSourcesLoad =
	| { readonly kind: "loaded"; readonly plugins: BuiltInPlugins }
	| { readonly kind: "missing" };

/**
 * Reads the built-in sources, checks and extracts their artifacts into the
 * cache and drops what no source offers anymore. A refused artifact becomes a rejection
 * with reason `invalid_artifact` or `unsafe_artifact`, an unreadable
 * `workbench-source.json` an unreadable entry.
 */
export async function loadBuiltInSources({
	sourcesDirectory,
	cacheDirectory,
}: BuiltInSourcesConfig): Promise<BuiltInSourcesLoad> {
	const directories = await sourceDirectoriesIn(sourcesDirectory);
	if (directories === null) return { kind: "missing" };
	await mkdir(cacheDirectory, { recursive: true });
	await linkSdk(cacheDirectory);
	const sources: SourceRead[] = [];
	for (const directory of directories)
		sources.push(await readSource(directory, cacheDirectory));
	const artifacts = sources.flatMap((source) =>
		source.kind === "read" ? source.artifacts : [],
	);
	const claims = servedDirectoryClaims(
		artifacts.flatMap((read) =>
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
	await dropUnoffered(
		cacheDirectory,
		new Set(extracted.map(({ digest }) => digest)),
	);
	return {
		kind: "loaded",
		plugins: {
			discovery: {
				packages: extracted.map(({ pluginPackage }) => pluginPackage),
				unreadable: sources.flatMap((source) =>
					source.kind === "unreadable" ? [source.unreadable] : [],
				),
				rejected: [
					...artifacts.flatMap((read) =>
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
	const error = new InvalidArtifactError(
		`its client files would lie below ${quote(directory)}, where those of ${quote(holder.pluginPackage.pluginId)} lie`,
	);
	return {
		plugin: artifact.pluginPackage.pluginId,
		reason: error.reason,
		detail: `the artifact ${quote(artifact.pluginPackage.packageName)}: ${error.message}`,
	};
}

async function sourceDirectoriesIn(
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

/** Server bundles keep `@workbench/sdk` external; this link lets them import the instance's own copy. */
async function linkSdk(cacheDirectory: string): Promise<void> {
	const link = join(cacheDirectory, NODE_MODULES, SDK_PACKAGE);
	await mkdir(dirname(link), { recursive: true });
	await rm(link, { recursive: true, force: true });
	await symlink(await sdkPackageRoot(), link, "dir");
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

async function readSource(
	directory: string,
	cacheDirectory: string,
): Promise<SourceRead> {
	const parsed = await parseSource(directory);
	if (parsed.kind === "unparsable")
		return {
			kind: "unreadable",
			unreadable: { directory, problem: `${SOURCE_FILE} ${parsed.problem}` },
		};
	const { source } = parsed;
	const artifacts: ArtifactRead[] = [];
	for (const plugin of source.plugins)
		artifacts.push(
			await readArtifact({ directory, source, plugin, cacheDirectory }),
		);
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
	readonly cacheDirectory: string;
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
			kind: "extracted",
			artifact: await extractArtifact(offer, named.fileName),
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

async function extractArtifact(
	{ directory, source, plugin, cacheDirectory }: ArtifactOffer,
	fileName: string,
): Promise<ExtractedArtifact> {
	if (!plugin.id.startsWith(`${source.publisher}/`))
		throw new InvalidArtifactError(
			`the source of the publisher ${quote(source.publisher)} offers the plugin ${quote(plugin.id)}`,
		);
	checkArtifactEntry({ path: fileName, kind: "file" });
	const bytes = await artifactBytes(join(directory, fileName));
	const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	if (digest !== plugin.artifact.sha256)
		throw new InvalidArtifactError(
			`its SHA-256 digest ${digest} is not the ${plugin.artifact.sha256} the source names`,
		);
	const archive = readArtifactArchive(bytes);
	const description = describedArtifact(archive, plugin);
	const client = clientOf(archive, description, digest);
	const extracted = join(cacheDirectory, digest);
	await writeOnce(extracted, archive);
	return {
		digest,
		pluginPackage: {
			packageName: fileName,
			pluginId: plugin.id,
			version: description.version,
			loadDefinition: () => importDefault(join(extracted, description.server)),
			...(description.migrations.length === 0
				? {}
				: { loadMigrations: async () => migrationsOf(archive, description) }),
		},
		client,
		files: new Map(
			servedPaths(archive, description).map((path) => [
				servedPathOf(digest, belowClient(path)),
				Bun.file(join(extracted, path)),
			]),
		),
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

function describedArtifact(
	archive: ReadonlyMap<string, Uint8Array>,
	plugin: OfferedPlugin,
): Description {
	const parsed = descriptionSchema.safeParse(
		jsonIn(archive, ARTIFACT_DESCRIPTION_FILE),
	);
	if (!parsed.success)
		throw new InvalidArtifactError(
			`${ARTIFACT_DESCRIPTION_FILE} is no valid description: ${z.prettifyError(parsed.error)}`,
		);
	const description = parsed.data;
	if (
		description.plugin !== plugin.id ||
		description.version !== plugin.version
	)
		throw new InvalidArtifactError(
			`${ARTIFACT_DESCRIPTION_FILE} describes ${quote(description.plugin)} ${description.version}, the source offers ${quote(plugin.id)} ${plugin.version}`,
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

function clientOf(
	archive: ReadonlyMap<string, Uint8Array>,
	description: Description,
	digest: string,
): PluginClient | undefined {
	if (description.client === null) return undefined;
	const { entry, stylesheet, catalog } = description.client;
	const checked = shellCatalogOf(jsonIn(archive, catalog));
	if (checked.catalog === undefined)
		throw new InvalidArtifactError(
			`the catalog ${quote(catalog)} is invalid: ${checked.problem}`,
		);
	return {
		catalog: checked.catalog,
		chunk: servedPathOf(digest, belowClient(entry)),
		stylesheet: servedPathOf(digest, belowClient(stylesheet)),
	};
}

function belowClient(path: string): string {
	return path.slice(CLIENT_DIRECTORY.length);
}

/** Only `client/` with the chunks and the stylesheet reaches the browser; server code, migrations and the catalog stay private. */
function servedPaths(
	archive: ReadonlyMap<string, Uint8Array>,
	description: Description,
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
	description: Description,
): readonly Migration[] {
	return migrationsInOrder(
		description.migrations.map((path) => ({
			name: basename(path),
			sql: decoder.decode(archive.get(path)),
		})),
	);
}

/** A directory named by its digest holds exactly that artifact, so an existing one is reused as is. */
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

async function dropUnoffered(
	cacheDirectory: string,
	kept: ReadonlySet<string>,
): Promise<void> {
	for (const entry of await readdir(cacheDirectory))
		if (entry !== NODE_MODULES && !kept.has(entry))
			await rm(join(cacheDirectory, entry), { recursive: true, force: true });
}
