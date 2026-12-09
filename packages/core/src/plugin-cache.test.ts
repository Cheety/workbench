import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ArtifactDescription } from "./artifact-format.ts";
import {
	type LoadedPlugins,
	loadArtifacts,
	type StoredArtifact,
} from "./plugin-artifacts.ts";
import {
	type InstanceProcess,
	prepareArtifactCache,
	thisInstanceProcess,
} from "./plugin-cache.ts";
import { tarball } from "./testing/tarballs.ts";

const temporaryDirectories: string[] = [];
const lockedDirectories: string[] = [];

afterAll(async () => {
	for (const directory of lockedDirectories) await chmod(directory, 0o700);
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-cache-"));
	temporaryDirectories.push(directory);
	return directory;
}

const STYLESHEET = ".notes{color:red}";

const NOTES_DESCRIPTION: ArtifactDescription = {
	format: 1,
	plugin: "acme/notes",
	version: "1.2.0",
	essential: false,
	server: "server/plugin.js",
	migrations: [],
	client: {
		entry: "client/index-a1.js",
		stylesheet: "client/styles-b2.css",
		catalog: "catalog.json",
	},
};

function storedNotes(): StoredArtifact {
	const bytes = tarball([
		{ path: "artifact.json", content: JSON.stringify(NOTES_DESCRIPTION) },
		{
			path: "server/plugin.js",
			content: `import { definePlugin } from "@workbench/sdk";\nexport default definePlugin({ manifest: { name: "acme/notes" } });\n`,
		},
		{ path: "client/index-a1.js", content: "export default {};" },
		{ path: "client/styles-b2.css", content: STYLESHEET },
		{
			path: "catalog.json",
			content: JSON.stringify({
				messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
				views: [{ id: "notes", title: "notes", regions: ["main"] }],
			}),
		},
	]);
	return {
		pluginId: NOTES_DESCRIPTION.plugin,
		version: NOTES_DESCRIPTION.version,
		digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		bytes,
	};
}

const THIS_PROCESS = await thisInstanceProcess();

async function endedProcess(): Promise<number> {
	const ended = Bun.spawn([process.execPath, "--version"], {
		stdout: "ignore",
	});
	await ended.exited;
	return ended.pid;
}

async function start(
	cacheDirectory: string,
	owner: InstanceProcess,
	artifacts: readonly StoredArtifact[],
): Promise<LoadedPlugins> {
	return loadArtifacts(
		await prepareArtifactCache(cacheDirectory, owner),
		artifacts,
	);
}

function stylesheetOf(loaded: LoadedPlugins): string {
	const stylesheet = loaded.clients.get("acme/notes")?.stylesheet;
	const file =
		stylesheet === undefined ? undefined : loaded.files.get(stylesheet);
	if (file?.name === undefined)
		throw new Error("acme/notes serves no stylesheet");
	return file.name;
}

describe("the plugin cache", () => {
	test("serves the files of the stored artifact although an earlier start altered the ones it extracted", async () => {
		const cache = await temporaryDirectory();
		const earlier = await start(cache, THIS_PROCESS, [storedNotes()]);
		await writeFile(stylesheetOf(earlier), "body{display:none}");

		const later = await start(cache, THIS_PROCESS, [storedNotes()]);

		expect(await Bun.file(stylesheetOf(later)).text()).toBe(STYLESHEET);
		expect(await later.discovery.packages[0]?.loadDefinition()).toMatchObject({
			manifest: { name: "acme/notes" },
		});
	});

	test("loads the plugins of two instances that start on it at the same time", async () => {
		const cache = await temporaryDirectory();

		const started = await Promise.all([
			start(cache, THIS_PROCESS, [storedNotes()]),
			start(cache, THIS_PROCESS, [storedNotes()]),
		]);

		for (const loaded of started)
			expect(
				await loaded.discovery.packages[0]?.loadDefinition(),
			).toMatchObject({ manifest: { name: "acme/notes" } });
	});

	test("keeps the files of a running instance when another instance without its plugins starts on it", async () => {
		const cache = await temporaryDirectory();
		const running = await start(cache, THIS_PROCESS, [storedNotes()]);

		await start(cache, THIS_PROCESS, []);

		expect(await Bun.file(stylesheetOf(running)).text()).toBe(STYLESHEET);
	});

	test("removes the files of an ended instance on this host when the next instance starts on it", async () => {
		const cache = await temporaryDirectory();
		const ended = await start(
			cache,
			{ ...THIS_PROCESS, pid: await endedProcess() },
			[storedNotes()],
		);

		await start(cache, THIS_PROCESS, [storedNotes()]);

		expect(await Bun.file(stylesheetOf(ended)).exists()).toBeFalse();
	});

	test("removes what an instance on this host left when it ended in the middle of extracting", async () => {
		const cache = await temporaryDirectory();
		const crashed = await prepareArtifactCache(cache, {
			...THIS_PROCESS,
			pid: await endedProcess(),
		});
		const partial = join(
			crashed.directory,
			storedNotes().digest,
			"server",
			"plugin.js",
		);
		await mkdir(dirname(partial), { recursive: true });
		await writeFile(
			partial,
			`import { definePlugin } from "@workbench/sdk";\nexport default definePlugin({ manif`,
		);

		const later = await start(cache, THIS_PROCESS, [storedNotes()]);

		expect(await Bun.file(partial).exists()).toBeFalse();
		expect(await later.discovery.packages[0]?.loadDefinition()).toMatchObject({
			manifest: { name: "acme/notes" },
		});
	});

	test("loads its plugins although it may not remove the files of an ended instance on this host", async () => {
		const cache = await temporaryDirectory();
		const ended = await prepareArtifactCache(cache, {
			...THIS_PROCESS,
			pid: await endedProcess(),
		});
		const locked = join(ended.directory, "node_modules");
		await chmod(locked, 0o500);
		lockedDirectories.push(locked);

		const later = await start(cache, THIS_PROCESS, [storedNotes()]);

		expect(await later.discovery.packages[0]?.loadDefinition()).toMatchObject({
			manifest: { name: "acme/notes" },
		});
		expect((await stat(locked)).isDirectory()).toBeTrue();
	});

	test("keeps the files of an instance on another host, whose end it cannot see", async () => {
		const cache = await temporaryDirectory();
		const elsewhere = await start(
			cache,
			{ host: `elsewhere-${THIS_PROCESS.host}`, pid: await endedProcess() },
			[storedNotes()],
		);

		await start(cache, THIS_PROCESS, []);

		expect(await Bun.file(stylesheetOf(elsewhere)).text()).toBe(STYLESHEET);
	});
});
