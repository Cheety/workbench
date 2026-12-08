import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import {
	installBuiltInPluginsOnFirstStart,
	loadActivePlugins,
	refreshBuiltInPlugins,
} from "./installed-plugins.ts";
import { prepareArtifactCache } from "./plugin-artifacts.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";
import { tarball } from "./testing/tarballs.ts";

const INSTALLED_AT = new Date("2026-12-01T09:00:00.000Z");

const REFRESHED_AT = new Date("2026-12-02T09:00:00.000Z");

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

type Offer = {
	readonly id: string;
	readonly version?: string;
	readonly essential?: boolean;
	readonly bytes?: Uint8Array<ArrayBuffer>;
};

function artifact({
	id,
	version = "1.0.0",
	essential = false,
}: Offer): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin: id,
		version,
		essential,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `import { definePlugin } from "@workbench/sdk";\nexport default definePlugin({ manifest: { name: ${JSON.stringify(id)} } });\n`,
		},
	]);
}

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function writeSource(
	sourcesDirectory: string,
	publisher: string,
	offers: readonly Offer[],
): Promise<void> {
	const directory = join(sourcesDirectory, publisher);
	await rm(directory, { recursive: true, force: true });
	await mkdir(directory, { recursive: true });
	const plugins = [];
	for (const offer of offers) {
		const version = offer.version ?? "1.0.0";
		const bytes = offer.bytes ?? artifact(offer);
		const fileName = `${offer.id.replace("/", "-")}-${version}.tar.gz`;
		await Bun.write(join(directory, fileName), bytes);
		plugins.push({
			id: offer.id,
			version,
			artifact: {
				url: `https://built-in.workbench.invalid/${publisher}/${fileName}`,
				sha256: sha256(bytes),
			},
		});
	}
	await writeFile(
		join(directory, "workbench-source.json"),
		JSON.stringify({ format: 1, publisher, plugins, signature: null }),
	);
}

const pluginRows = z.array(
	z.object({
		publisher: z.string(),
		name: z.string(),
		version: z.string(),
		digest: z.string(),
		source: z.string(),
		active: z.boolean(),
		artifact: z.instanceof(Uint8Array),
		installed_at: z.date(),
	}),
);

const digestRows = z.tuple([z.object({ digest: z.string() })]);

let database: FreshDatabase;

beforeEach(async () => {
	database = await createFreshDatabase();
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			lockRetryDelayMs: () => 0,
			setTimer: setSystemTimer,
			logger: recordingLogger().logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		new AbortController().signal,
	);
});

afterEach(async () => {
	await database.drop();
});

async function installedRows() {
	return pluginRows.parse([
		...(await database.sql`
			SELECT publisher, name, version, digest, source, active, artifact, installed_at
			FROM core.plugins ORDER BY publisher, name`),
	]);
}

function installing(sourcesDirectory: string, now: Date = INSTALLED_AT) {
	const { logger, entries } = recordingLogger();
	return {
		installation: { sourcesDirectory, now: () => now, logger },
		entries,
	};
}

const waitingRow = z.tuple([z.object({ waiting: z.number() })]);

async function untilSessionsWaitForALock(count: number): Promise<void> {
	for (;;) {
		const [{ waiting }] = waitingRow.parse([
			...(await database.sql`
				SELECT count(*)::integer AS waiting FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock'`),
		]);
		if (waiting >= count) return;
	}
}

function logged(entries: readonly LogEntry[], message: string): LogEntry[] {
	return entries.filter((entry) => entry.message === message);
}

describe("installing the built-in plugins on the first start", () => {
	test("installs every plugin the built-in sources offer and marks exactly the essential ones active", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const layout = artifact({ id: "acme/layout", essential: true });
		const notes = artifact({ id: "acme/notes", version: "1.2.0" });
		await writeSource(sources, "acme", [
			{ id: "acme/layout", bytes: layout },
			{ id: "acme/notes", version: "1.2.0", bytes: notes },
		]);
		const { installation, entries } = installing(sources);

		await installBuiltInPluginsOnFirstStart(database.sql, installation);

		expect(await installedRows()).toEqual([
			{
				publisher: "acme",
				name: "layout",
				version: "1.0.0",
				digest: sha256(layout),
				source: "built_in",
				active: true,
				artifact: expect.any(Uint8Array),
				installed_at: INSTALLED_AT,
			},
			{
				publisher: "acme",
				name: "notes",
				version: "1.2.0",
				digest: sha256(notes),
				source: "built_in",
				active: false,
				artifact: expect.any(Uint8Array),
				installed_at: INSTALLED_AT,
			},
		]);
		expect((await installedRows()).map((row) => sha256(row.artifact))).toEqual([
			sha256(layout),
			sha256(notes),
		]);
		expect(logged(entries, "plugins installed")).toEqual([
			expect.objectContaining({
				level: "info",
				plugins: ["acme/layout", "acme/notes"],
				active: ["acme/layout"],
			}),
		]);
	});

	test("installs nothing again on a later start, without reading the built-in sources", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/layout", essential: true },
			{ id: "acme/notes" },
		]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		await database.sql`UPDATE core.plugins SET active = NOT active`;
		await database.sql`DELETE FROM core.plugins WHERE name = 'layout'`;
		await rm(sources, { recursive: true });
		const before = await installedRows();
		const { installation, entries } = installing(sources, REFRESHED_AT);

		await installBuiltInPluginsOnFirstStart(database.sql, installation);

		expect(await installedRows()).toEqual(before);
		expect(entries).toEqual([]);
	});

	test("installs the offer of exactly one of two instances that start against the same empty database", async () => {
		const sourcesOfOne = await temporaryDirectory("workbench-sources-");
		const sourcesOfOther = await temporaryDirectory("workbench-sources-");
		await writeSource(sourcesOfOne, "acme", [
			{ id: "acme/board" },
			{ id: "acme/notes" },
		]);
		await writeSource(sourcesOfOther, "acme", [
			{ id: "acme/layout", version: "1.1.0" },
			{ id: "acme/notes", version: "1.1.0" },
		]);
		const one = installing(sourcesOfOne);
		const other = installing(sourcesOfOther, REFRESHED_AT);
		const oneSql = new SQL(database.url, { max: 1 });
		const otherSql = new SQL(database.url, { max: 1 });
		const blockerSql = new SQL(database.url, { max: 1 });
		try {
			await blockerSql`BEGIN`;
			await blockerSql`LOCK TABLE core.plugins IN ACCESS EXCLUSIVE MODE`;
			const installs = Promise.all([
				installBuiltInPluginsOnFirstStart(oneSql, one.installation),
				installBuiltInPluginsOnFirstStart(otherSql, other.installation),
			]);
			await untilSessionsWaitForALock(2);
			await blockerSql`COMMIT`;

			await installs;
		} finally {
			await Promise.all([oneSql.close(), otherSql.close(), blockerSql.close()]);
		}

		expect([
			[
				{ name: "board", version: "1.0.0", installed_at: INSTALLED_AT },
				{ name: "notes", version: "1.0.0", installed_at: INSTALLED_AT },
			],
			[
				{ name: "layout", version: "1.1.0", installed_at: REFRESHED_AT },
				{ name: "notes", version: "1.1.0", installed_at: REFRESHED_AT },
			],
		]).toContainEqual(
			(await installedRows()).map(({ name, version, installed_at }) => ({
				name,
				version,
				installed_at,
			})),
		);
		expect(
			[...one.entries, ...other.entries].filter(
				({ message }) => message === "plugins installed",
			),
		).toHaveLength(1);
	});

	test("installs nothing while the built-in sources reject an artifact, reports it as not installed, and installs all on the first start they offer all", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [
			{ id: "acme/notes" },
			{ id: "acme/board", bytes: artifact({ id: "acme/other" }) },
		]);
		const rejecting = installing(sources);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			rejecting.installation,
		);
		const rowsWhileRejected = await installedRows();
		await writeSource(sources, "acme", [
			{ id: "acme/notes" },
			{ id: "acme/board" },
		]);

		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);

		expect(rowsWhileRejected).toEqual([]);
		expect((await installedRows()).map(({ name }) => name)).toEqual([
			"board",
			"notes",
		]);
		expect(logged(rejecting.entries, "plugins installed")).toEqual([]);
		expect(logged(rejecting.entries, "plugin not installed")).toEqual([
			expect.objectContaining({
				level: "error",
				plugin: "acme/board",
				reason: "invalid_artifact",
				detail: expect.stringContaining('"acme/other"'),
			}),
		]);
	});

	test("installs nothing while a source's description cannot be read, reports it as ignored, and installs all on the first start that reads every source", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [{ id: "acme/notes" }]);
		await mkdir(join(sources, "globex"));
		await writeFile(join(sources, "globex", "workbench-source.json"), "{");
		const ignoring = installing(sources);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			ignoring.installation,
		);
		const rowsWhileIgnored = await installedRows();
		await writeSource(sources, "globex", [{ id: "globex/board" }]);

		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);

		expect(rowsWhileIgnored).toEqual([]);
		expect(
			(await installedRows()).map(({ publisher, name }) => [publisher, name]),
		).toEqual([
			["acme", "notes"],
			["globex", "board"],
		]);
		expect(logged(ignoring.entries, "plugins installed")).toEqual([]);
		expect(logged(ignoring.entries, "plugin package ignored")).toEqual([
			expect.objectContaining({
				level: "error",
				directory: join(sources, "globex"),
				problem: expect.stringContaining("workbench-source.json"),
			}),
		]);
	});

	test("installs nothing while the built-in sources are missing, and installs them on the first start that finds them", async () => {
		const sources = join(
			await temporaryDirectory("workbench-sources-"),
			"absent",
		);
		const missing = installing(sources);
		await installBuiltInPluginsOnFirstStart(database.sql, missing.installation);
		const rowsWhileMissing = await installedRows();
		await writeSource(sources, "acme", [{ id: "acme/notes" }]);

		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);

		expect(rowsWhileMissing).toEqual([]);
		expect(logged(missing.entries, "built-in sources missing")).toEqual([
			expect.objectContaining({ level: "warn", directory: sources }),
		]);
		expect((await installedRows()).map(({ name }) => name)).toEqual(["notes"]);
	});
});

describe("refreshing the built-in plugins in development", () => {
	test("replaces the artifacts of installed built-in plugins, keeps their active mark and installs new ones by their essential mark", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		await writeSource(sources, "acme", [{ id: "acme/notes" }]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		await database.sql`UPDATE core.plugins SET active = true`;
		const rebuilt = artifact({ id: "acme/notes", version: "1.1.0" });
		await writeSource(sources, "acme", [
			{ id: "acme/notes", version: "1.1.0", bytes: rebuilt },
			{ id: "acme/layout", essential: true },
			{ id: "acme/board" },
		]);

		await refreshBuiltInPlugins(
			database.sql,
			installing(sources, REFRESHED_AT).installation,
		);

		expect(
			(await installedRows()).map(
				({ name, version, digest, active, installed_at }) => ({
					name,
					version,
					digest,
					active,
					installed_at,
				}),
			),
		).toEqual([
			expect.objectContaining({ name: "board", active: false }),
			expect.objectContaining({
				name: "layout",
				active: true,
				installed_at: REFRESHED_AT,
			}),
			{
				name: "notes",
				version: "1.1.0",
				digest: sha256(rebuilt),
				active: true,
				installed_at: INSTALLED_AT,
			},
		]);
	});
});

describe("loading the active plugins", () => {
	test("loads exactly the plugins marked active from their stored artifacts, without the built-in sources", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const cache = await temporaryDirectory("workbench-cache-");
		await prepareArtifactCache(cache);
		await writeSource(sources, "acme", [
			{ id: "acme/layout", essential: true },
			{ id: "acme/notes" },
			{ id: "acme/board" },
		]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		await database.sql`UPDATE core.plugins SET active = true WHERE name = 'notes'`;
		await rm(sources, { recursive: true });

		const { active, plugins } = await loadActivePlugins(database.sql, cache);

		expect(active).toEqual(["acme/layout", "acme/notes"]);
		expect(plugins.discovery.packages.map(({ pluginId }) => pluginId)).toEqual([
			"acme/layout",
			"acme/notes",
		]);
		expect(await plugins.discovery.packages[1]?.loadDefinition()).toMatchObject(
			{ manifest: { name: "acme/notes" } },
		);
	});

	test("keeps the extraction of an installed plugin no longer marked active, which an instance started before may still serve", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const cache = await temporaryDirectory("workbench-cache-");
		await prepareArtifactCache(cache);
		await writeSource(sources, "acme", [
			{ id: "acme/layout", essential: true },
			{ id: "acme/notes", essential: true },
		]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		await loadActivePlugins(database.sql, cache);
		const [notes] = digestRows.parse([
			...(await database.sql`
				UPDATE core.plugins SET active = false WHERE name = 'notes' RETURNING digest`),
		]);

		await loadActivePlugins(database.sql, cache);

		expect(await readdir(join(cache, notes.digest))).toContain("artifact.json");
	});

	test("keeps the extraction another instance sharing the cache is still writing", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const cache = await temporaryDirectory("workbench-cache-");
		await prepareArtifactCache(cache);
		await writeSource(sources, "acme", [{ id: "acme/notes", essential: true }]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		const staging = join(cache, ".extracting-other-instance");
		await mkdir(join(staging, "server"), { recursive: true });
		await writeFile(join(staging, "artifact.json"), "{}");

		await loadActivePlugins(database.sql, cache);

		expect(await readdir(staging)).toContain("artifact.json");
	});

	test("drops the extraction of an artifact no plugin is installed with anymore", async () => {
		const sources = await temporaryDirectory("workbench-sources-");
		const cache = await temporaryDirectory("workbench-cache-");
		await prepareArtifactCache(cache);
		await writeSource(sources, "acme", [{ id: "acme/notes", essential: true }]);
		await installBuiltInPluginsOnFirstStart(
			database.sql,
			installing(sources).installation,
		);
		await loadActivePlugins(database.sql, cache);
		const [replaced] = digestRows.parse([
			...(await database.sql`SELECT digest FROM core.plugins`),
		]);
		await writeSource(sources, "acme", [
			{ id: "acme/notes", version: "1.1.0", essential: true },
		]);
		await refreshBuiltInPlugins(
			database.sql,
			installing(sources, REFRESHED_AT).installation,
		);

		await loadActivePlugins(database.sql, cache);

		expect(await readdir(cache)).not.toContain(replaced.digest);
	});
});
