import { afterAll, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { ArtifactDescription, SourcePlugin } from "./artifact-format.ts";
import {
	readBuiltInSources,
	removeEndedStagingDirectories,
	stagingDirectoryOf,
} from "./built-in-sources.ts";
import type { PluginPackage } from "./discovered-plugins.ts";
import { type LoadedPlugins, loadArtifacts } from "./plugin-artifacts.ts";
import { prepareArtifactCache, thisInstanceProcess } from "./plugin-cache.ts";
import { loadEveryOfferedPlugin } from "./testing/offered-plugins.ts";
import { type TarEntry, tarball } from "./testing/tarballs.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

const NOTES_SERVER = `import { definePlugin } from "@workbench/sdk";
export default definePlugin({ manifest: { name: "acme/notes", version: "1.2.0" } });
`;

const NOTES_CATALOG = {
	messages: {
		en: { notes: "Notes", unused: "Unused" },
		de: { notes: "Notizen" },
	},
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
};

const NOTES_CLIENT = {
	entry: "client/index-a1.js",
	stylesheet: "client/styles-b2.css",
	catalog: "catalog.json",
};

const NOTES_DESCRIPTION: ArtifactDescription = {
	format: 1,
	plugin: "acme/notes",
	version: "1.2.0",
	essential: false,
	server: "server/plugin.js",
	migrations: ["migrations/0001_notes.sql"],
	client: NOTES_CLIENT,
};

function notesArtifact(
	description: ArtifactDescription = NOTES_DESCRIPTION,
	changed: readonly TarEntry[] = [],
): Uint8Array<ArrayBuffer> {
	const entries: TarEntry[] = [
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: NOTES_SERVER },
		{
			path: "migrations/0001_notes.sql",
			content: "CREATE TABLE notes (id bigint PRIMARY KEY);",
		},
		{ path: "client/index-a1.js", content: "export default {};" },
		{ path: "client/chunk-c3.js", content: "export const shared = 1;" },
		{ path: "client/styles-b2.css", content: ".notes{color:red}" },
		{ path: "catalog.json", content: JSON.stringify(NOTES_CATALOG) },
	];
	const changedPaths = new Set(changed.map(({ path }) => path));
	return tarball([
		...entries.filter(({ path }) => !changedPaths.has(path)),
		...changed,
	]);
}

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

type OfferedArtifact = {
	readonly id: string;
	readonly version?: string;
	readonly bytes: Uint8Array<ArrayBuffer>;
	readonly fileName?: string;
	readonly sha256?: string;
	readonly written?: boolean;
};

async function writeSource(
	sourcesDirectory: string,
	publisher: string,
	artifacts: readonly OfferedArtifact[],
): Promise<string> {
	const directory = join(sourcesDirectory, publisher);
	await mkdir(directory, { recursive: true });
	const plugins: SourcePlugin[] = [];
	for (const artifact of artifacts) {
		const version = artifact.version ?? "1.2.0";
		const fileName =
			artifact.fileName ?? `${artifact.id.replace("/", "-")}-${version}.tar.gz`;
		if (artifact.written ?? true)
			await Bun.write(join(directory, fileName), artifact.bytes);
		plugins.push({
			id: artifact.id,
			version,
			artifact: {
				url: `file://${join(directory, fileName)}`,
				sha256: artifact.sha256 ?? sha256(artifact.bytes),
			},
		});
	}
	await writeFile(
		join(directory, "workbench-source.json"),
		JSON.stringify({ format: 1, publisher, plugins, signature: null }),
	);
	return directory;
}

async function read(sourcesDirectory: string) {
	const read = await readBuiltInSources(sourcesDirectory);
	if (read.kind === "missing")
		throw new Error("the sources directory is missing");
	return read;
}

async function load(
	sourcesDirectory: string,
	cacheDirectory?: string,
): Promise<LoadedPlugins> {
	return loadEveryOfferedPlugin({
		sourcesDirectory,
		cacheDirectory:
			cacheDirectory ?? (await temporaryDirectory("workbench-cache-")),
	});
}

function onlyPackage(loaded: LoadedPlugins): PluginPackage {
	const [only, ...others] = loaded.discovery.packages;
	if (only === undefined || others.length > 0)
		throw new Error(`expected one package, got ${others.length + 1}`);
	return only;
}

describe("the built-in sources of an instance", () => {
	test("offer each plugin of a source with the definition from the server part of its artifact", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);

		const pluginPackage = onlyPackage(await load(sources));
		const definition = await pluginPackage.loadDefinition();

		expect(pluginPackage).toMatchObject({
			pluginId: "acme/notes",
			version: "1.2.0",
			packageName: "acme-notes-1.2.0.tar.gz",
		});
		expect(definition).toMatchObject({
			manifest: { name: "acme/notes", version: "1.2.0" },
		});
	});

	test("offer each verified artifact with its digest and the essential mark of its description", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const notes = notesArtifact({ ...NOTES_DESCRIPTION, essential: true });
		const board = notesArtifact({ ...NOTES_DESCRIPTION, plugin: "acme/board" });
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notes },
			{ id: "acme/board", bytes: board },
		]);

		const { offered } = await read(sources);

		expect(offered).toEqual([
			{
				pluginId: "acme/notes",
				version: "1.2.0",
				digest: sha256(notes),
				essential: true,
				bytes: notes,
			},
			{
				pluginId: "acme/board",
				version: "1.2.0",
				digest: sha256(board),
				essential: false,
				bytes: board,
			},
		]);
	});

	test("offer the migrations the artifact lists", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);

		const migrations = await onlyPackage(
			await load(sources),
		).loadMigrations?.();

		expect(migrations).toEqual([
			{
				name: "0001_notes.sql",
				sql: "CREATE TABLE notes (id bigint PRIMARY KEY);",
			},
		]);
	});

	test("order the migrations by file name the way a migrations directory orders them", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const listed = [
			"migrations/0001_notes_index.sql",
			"migrations/0001_notes2.sql",
		];
		await writeSource(sources, "acme", [
			{
				id: "acme/notes",
				bytes: notesArtifact(
					{ ...NOTES_DESCRIPTION, migrations: listed },
					listed.map((path) => ({ path, content: "SELECT 1;" })),
				),
			},
		]);

		const migrations = await onlyPackage(
			await load(sources),
		).loadMigrations?.();

		expect(migrations?.map(({ name }) => name)).toEqual([
			"0001_notes2.sql",
			"0001_notes_index.sql",
		]);
	});

	test("declare no migrations for an artifact that lists none, so the plugin needs no database", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{
				id: "acme/notes",
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, migrations: [] }),
			},
		]);

		const pluginPackage = onlyPackage(await load(sources));

		expect(pluginPackage.loadMigrations).toBeUndefined();
	});

	test("name the catalog, chunk and stylesheet of a client part by their place in client/ below the first 16 hex digits of its digest", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const bytes = notesArtifact();
		await writeSource(sources, "acme", [{ id: "acme/notes", bytes }]);
		const directory = sha256(bytes).slice(0, 16);

		const { clients } = await load(sources);

		expect(clients.get("acme/notes")).toEqual({
			catalog: {
				messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
				views: [{ id: "notes", title: "notes", regions: ["main"] }],
				commands: [],
				contributions: [],
				settings: [],
				layout: false,
			},
			chunk: `/plugins/${directory}/index-a1.js`,
			stylesheet: `/plugins/${directory}/styles-b2.css`,
		});
	});

	test("serve the client files of an artifact and nothing else of it", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const bytes = notesArtifact();
		await writeSource(sources, "acme", [{ id: "acme/notes", bytes }]);
		const directory = sha256(bytes).slice(0, 16);

		const { files } = await load(sources);

		expect([...files.keys()].sort()).toEqual([
			`/plugins/${directory}/chunk-c3.js`,
			`/plugins/${directory}/index-a1.js`,
			`/plugins/${directory}/styles-b2.css`,
		]);
		expect(await files.get(`/plugins/${directory}/index-a1.js`)?.text()).toBe(
			"export default {};",
		);
	});

	test("offer a plugin without a client part to the kernel only", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{
				id: "acme/notes",
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, client: null }),
			},
		]);

		const loaded = await load(sources);

		expect(loaded.discovery.packages).toHaveLength(1);
		expect(loaded.clients.size).toBe(0);
		expect(loaded.files.size).toBe(0);
	});

	test("read one source per directory, each with its own publisher", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);
		await writeSource(sources, "globex", [
			{
				id: "globex/notes",
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, plugin: "globex/notes" }),
			},
		]);

		const { discovery } = await load(sources);

		expect(discovery.packages.map(({ pluginId }) => pluginId).sort()).toEqual([
			"acme/notes",
			"globex/notes",
		]);
	});

	test("skip the staging directory a crashed build left with part of a source", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);
		await mkdir(join(sources, ".globex.staging"));
		await Bun.write(
			join(sources, ".globex.staging", "globex-notes-1.2.0.tar.gz"),
			notesArtifact({ ...NOTES_DESCRIPTION, plugin: "globex/notes" }),
		);

		const { discovery } = await load(sources);

		expect(discovery).toEqual({
			packages: [expect.objectContaining({ pluginId: "acme/notes" })],
			unreadable: [],
			rejected: [],
		});
	});

	test("skip the staging directory a crashed build left with a complete source", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);
		const built = await writeSource(sources, "globex", [
			{
				id: "globex/notes",
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, plugin: "globex/notes" }),
			},
		]);
		await rename(built, join(sources, ".globex.staging"));

		const { discovery } = await load(sources);

		expect(discovery.packages.map(({ pluginId }) => pluginId)).toEqual([
			"acme/notes",
		]);
	});

	test("are missing when their directory does not exist", async () => {
		const parent = await temporaryDirectory("workbench-sources-");

		const read = await readBuiltInSources(join(parent, "absent"));

		expect(read).toEqual({ kind: "missing" });
	});
});

describe("an artifact the built-in sources refuse", () => {
	test.each([
		[
			"a symbolic link",
			notesArtifact(NOTES_DESCRIPTION, [
				{ path: "client/evil.js", type: "2", linkTarget: "/etc/passwd" },
			]),
		],
		[
			"a path that climbs out",
			notesArtifact(NOTES_DESCRIPTION, [
				{ path: "../../evil.js", content: "evil" },
			]),
		],
		[
			"a description whose server part climbs out",
			notesArtifact({ ...NOTES_DESCRIPTION, server: "../../../evil.js" }),
		],
	])("is unsafe with %s", async (_, bytes) => {
		const sources = await temporaryDirectory("workbench-sources-");
		const cache = await temporaryDirectory("workbench-cache-");
		await writeSource(sources, "acme", [{ id: "acme/notes", bytes }]);

		const loaded = await load(sources, cache);

		expect(loaded.discovery.packages).toEqual([]);
		expect(loaded.discovery.rejected).toEqual([
			{
				plugin: "acme/notes",
				reason: "unsafe_artifact",
				detail: expect.stringContaining('"acme-notes-1.2.0.tar.gz"'),
			},
		]);
		expect(loaded.clients.size).toBe(0);
		expect(
			(await readdir(cache, { recursive: true })).filter(
				(path) => path.includes(sep) && !path.includes("node_modules"),
			),
		).toEqual([]);
	});

	test.each([
		["a digest the source does not name", { sha256: "0".repeat(64) }, "digest"],
		["a file missing in the source directory", { written: false }, "missing"],
		[
			"a description of another plugin",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					plugin: "acme/board",
				}),
			},
			"acme/board",
		],
		[
			"a description of another version",
			{ bytes: notesArtifact({ ...NOTES_DESCRIPTION, version: "9.0.0" }) },
			"9.0.0",
		],
		[
			"a server part the archive lacks",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					server: "server/absent.js",
				}),
			},
			"server/absent.js",
		],
		[
			"a catalog the schema rejects",
			{
				bytes: notesArtifact(NOTES_DESCRIPTION, [
					{ path: "catalog.json", content: '{"views":"none"}' },
				]),
			},
			"catalog",
		],
		[
			"an entry outside client/",
			{
				bytes: notesArtifact(
					{
						...NOTES_DESCRIPTION,
						client: { ...NOTES_CLIENT, entry: "index-a1.js" },
					},
					[{ path: "index-a1.js", content: "export default {};" }],
				),
			},
			"index-a1.js",
		],
		[
			"a stylesheet outside client/",
			{
				bytes: notesArtifact(
					{
						...NOTES_DESCRIPTION,
						client: { ...NOTES_CLIENT, stylesheet: "styles.css" },
					},
					[{ path: "styles.css", content: ".notes{color:red}" }],
				),
			},
			"styles.css",
		],
		[
			"a file that another file lies below",
			{
				bytes: notesArtifact(NOTES_DESCRIPTION, [
					{ path: "client", content: "not a directory" },
				]),
			},
			'"client"',
		],
		[
			"a server part inside client/, where the browser could fetch it",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					server: "client/chunk-c3.js",
				}),
			},
			"client/chunk-c3.js",
		],
		[
			"a migration inside client/",
			{
				bytes: notesArtifact(
					{ ...NOTES_DESCRIPTION, migrations: ["client/0001_notes.sql"] },
					[{ path: "client/0001_notes.sql", content: "SELECT 1;" }],
				),
			},
			"client/0001_notes.sql",
		],
		[
			"a catalog inside client/",
			{
				bytes: notesArtifact(
					{
						...NOTES_DESCRIPTION,
						client: { ...NOTES_CLIENT, catalog: "client/catalog.json" },
					},
					[
						{
							path: "client/catalog.json",
							content: JSON.stringify(NOTES_CATALOG),
						},
					],
				),
			},
			"client/catalog.json",
		],
		[
			"a requirement that names no plugin ID",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					requires: { board: "^1.0.0" },
				}),
			},
			"requires",
		],
		[
			"a requirement without a SemVer range",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					requires: { "acme/board": "latest" },
				}),
			},
			"requires",
		],
		[
			"an optional plugin that names no plugin ID",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					optional: { board: "^1.0.0" },
				}),
			},
			"optional",
		],
		[
			"an optional plugin without a SemVer range",
			{
				bytes: notesArtifact({
					...NOTES_DESCRIPTION,
					optional: { "acme/board": "latest" },
				}),
			},
			"optional",
		],
		[
			"a workbench range that is no SemVer range",
			{
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, workbench: "latest" }),
			},
			"workbench",
		],
		["bytes that are no archive", { bytes: new Uint8Array([1, 2, 3]) }, "gzip"],
	])("is invalid with %s", async (_, change, named) => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact(), ...change },
		]);

		const { discovery } = await load(sources);

		expect(discovery.packages).toEqual([]);
		expect(discovery.rejected).toEqual([
			{
				plugin: "acme/notes",
				reason: "invalid_artifact",
				detail: expect.stringContaining(named),
			},
		]);
	});

	test("is invalid when the source offers it for another publisher", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "globex", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);

		const { discovery } = await load(sources);

		expect(discovery.rejected).toEqual([
			{
				plugin: "acme/notes",
				reason: "invalid_artifact",
				detail: expect.stringContaining('"globex"'),
			},
		]);
	});

	test("is invalid when its URL names a file that cannot be decoded, while the other plugins of the source still load", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{
				id: "acme/notes",
				bytes: notesArtifact(),
				fileName: "notes-%ZZ.tar.gz",
			},
			{
				id: "acme/board",
				bytes: notesArtifact({ ...NOTES_DESCRIPTION, plugin: "acme/board" }),
			},
		]);

		const { discovery } = await load(sources);

		expect(discovery.packages.map(({ pluginId }) => pluginId)).toEqual([
			"acme/board",
		]);
		expect(discovery.rejected).toEqual([
			{
				plugin: "acme/notes",
				reason: "invalid_artifact",
				detail: expect.stringContaining("notes-%ZZ.tar.gz"),
			},
		]);
	});

	test("leaves a source with an unreadable workbench-source.json as unreadable", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await mkdir(join(sources, "acme"));
		await writeFile(
			join(sources, "acme", "workbench-source.json"),
			'{"format":2}',
		);

		const { discovery } = await load(sources);

		expect(discovery).toEqual({
			packages: [],
			unreadable: [
				{
					directory: join(sources, "acme"),
					problem: expect.stringContaining("workbench-source.json"),
				},
			],
			rejected: [],
		});
	});
});

describe("a stored artifact the instance loads", () => {
	test("is invalid when its bytes no longer match the digest recorded at its installation", async () => {
		const cache = await prepareArtifactCache(
			await temporaryDirectory("workbench-cache-"),
			await thisInstanceProcess(),
		);
		const installed = notesArtifact();
		const tampered = notesArtifact(NOTES_DESCRIPTION, [
			{ path: "server/plugin.js", content: "export default {};" },
		]);

		const { discovery } = await loadArtifacts(cache, [
			{
				pluginId: "acme/notes",
				version: "1.2.0",
				digest: sha256(installed),
				bytes: tampered,
			},
		]);

		expect(discovery.packages).toEqual([]);
		expect(discovery.rejected).toEqual([
			{
				plugin: "acme/notes",
				reason: "invalid_artifact",
				detail: expect.stringContaining(sha256(installed)),
			},
		]);
	});
});

const THIS_PROCESS = await thisInstanceProcess();

async function endedProcess(): Promise<number> {
	const ended = Bun.spawn([process.execPath, "--version"], {
		stdout: "ignore",
	});
	await ended.exited;
	return ended.pid;
}

async function leaveStagingDirectory(directory: string): Promise<void> {
	await mkdir(directory);
	await Bun.write(join(directory, "acme-notes-1.2.0.tar.gz"), notesArtifact());
}

describe("staging directories of builds", () => {
	test("are removed once the process of their build has ended", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await leaveStagingDirectory(
			stagingDirectoryOf(sources, "acme", {
				...THIS_PROCESS,
				pid: await endedProcess(),
			}),
		);

		await removeEndedStagingDirectories(sources, THIS_PROCESS);

		expect(await readdir(sources)).toEqual([]);
	});

	test("are removed when they name no build process", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await leaveStagingDirectory(join(sources, ".acme.staging"));

		await removeEndedStagingDirectories(sources, THIS_PROCESS);

		expect(await readdir(sources)).toEqual([]);
	});

	test("are kept while the process of their build runs", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const staging = stagingDirectoryOf(sources, "acme", THIS_PROCESS);
		await leaveStagingDirectory(staging);

		await removeEndedStagingDirectories(sources, THIS_PROCESS);

		expect(await readdir(staging)).toEqual(["acme-notes-1.2.0.tar.gz"]);
	});

	test("are kept when their build ran on another host", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const staging = stagingDirectoryOf(sources, "acme", {
			host: "elsewhere.example",
			pid: await endedProcess(),
		});
		await leaveStagingDirectory(staging);

		await removeEndedStagingDirectories(sources, THIS_PROCESS);

		expect(await readdir(staging)).toEqual(["acme-notes-1.2.0.tar.gz"]);
	});

	test("leave sources and a missing sources directory alone", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes", bytes: notesArtifact() },
		]);

		await removeEndedStagingDirectories(sources, THIS_PROCESS);
		await removeEndedStagingDirectories(join(sources, "absent"), THIS_PROCESS);

		expect(await readdir(sources)).toEqual(["acme"]);
	});
});
