import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import type { ArtifactDescription } from "./artifact-format.ts";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { markActivePlugins } from "./testing/installed-plugins.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";
import { tarball } from "./testing/tarballs.ts";
import { createWorkspace } from "./workspaces.ts";

const MAIN = new URL("./main.ts", import.meta.url).pathname;
const REPOSITORY = new URL("../../../", import.meta.url).pathname;
const PROCESSES_TIMEOUT_MS = 30_000;

const WORKSPACE = {
	id: "00000000-0000-4000-8000-00000000aaaa",
	name: "Alpha",
	createdAt: new Date("2026-12-01T08:00:00.000Z"),
};

const HEAVY_JOB = "00000000-0000-4000-b000-000000000001";
const LIGHT_JOB = "00000000-0000-4000-b000-000000000002";
const EARLIER_HEAVY_JOB = "00000000-0000-4000-b000-000000000003";

const processes: Subprocess[] = [];
const databases: FreshDatabase[] = [];
const temporaryDirectories: string[] = [];
let sourcesDirectory = "";

beforeAll(async () => {
	sourcesDirectory = await mkdtemp(join(tmpdir(), "workbench-sources-"));
	await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory });
});

afterAll(async () => {
	await rm(sourcesDirectory, { recursive: true, force: true });
});

afterEach(async () => {
	for (const running of processes.splice(0)) {
		running.kill("SIGKILL");
		await running.exited;
	}
	for (const database of databases.splice(0)) await database.drop();
	for (const directory of temporaryDirectories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

type LogEntry = Record<string, unknown>;

function readLog(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	const nextEntry = async (): Promise<LogEntry | undefined> => {
		for (;;) {
			const end = buffered.indexOf("\n");
			if (end !== -1) {
				const line = buffered.slice(0, end);
				buffered = buffered.slice(end + 1);
				return JSON.parse(line);
			}
			const { done, value } = await reader.read();
			if (done) return undefined;
			buffered += decoder.decode(value, { stream: true });
		}
	};
	return {
		until: async (message: string): Promise<LogEntry[]> => {
			const entries: LogEntry[] = [];
			for (;;) {
				const entry = await nextEntry();
				if (entry === undefined)
					throw new Error(
						`log ended before "${message}": ${JSON.stringify(entries)}`,
					);
				entries.push(entry);
				if (entry.message === message) return entries;
			}
		},
	};
}

function spawnProcess(database: FreshDatabase, env: Record<string, string>) {
	const cacheDirectory = mkdtempSync(join(tmpdir(), "workbench-plugin-cache-"));
	temporaryDirectories.push(cacheDirectory);
	const spawned = Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			BUILT_IN_SOURCES_DIRECTORY: sourcesDirectory,
			PLUGIN_CACHE_DIRECTORY: cacheDirectory,
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			LOG_LEVEL: "debug",
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	processes.push(spawned);
	return { process: spawned, log: readLog(spawned.stdout) };
}

const HEAVY_WORKER = {
	PROCESS_ROLE: "worker",
	WORKER_JOB_CLASSES: "heavy",
};

type Migration = { readonly path: string; readonly content: string };

const NO_MIGRATIONS: readonly Migration[] = [];

const HEAVY_MIGRATION: Migration = {
	path: "migrations/0001_create_reports.sql",
	content: "CREATE TABLE reports (id text PRIMARY KEY);",
};

function pluginArtifact(
	plugin: string,
	manifest: Record<string, unknown>,
	migrations: readonly Migration[],
): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version: "1.0.0",
		essential: false,
		server: "server/plugin.js",
		migrations: migrations.map((migration) => migration.path),
		client: null,
	};
	const source = `const anything = {
	"~standard": {
		version: 1,
		vendor: "acme",
		validate: (value) => ({ value }),
		jsonSchema: { input: () => ({}), output: () => ({}) },
	},
};
export default {
	manifest: ${JSON.stringify({ name: plugin, ...manifest })},
	jobs: [{ name: "run", payload: anything, maxAttempts: 1, run: async () => {} }],
};
`;
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: source },
		...migrations,
	]);
}

async function activatePlugin(
	database: FreshDatabase,
	plugin: string,
	manifest: Record<string, unknown>,
	migrations: readonly Migration[],
): Promise<void> {
	const [publisher, name] = plugin.split("/");
	const artifact = pluginArtifact(plugin, manifest, migrations);
	await database.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES (${publisher}, ${name}, '1.0.0', ${sha256Of(artifact)}, 'added', true, ${artifact}, now())`;
}

/** A migrated database holding an active heavy and an active light plugin. */
async function databaseWithHeavyAndLightPlugins(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
	await markActivePlugins(database, sourcesDirectory, []);
	await activatePlugin(
		database,
		"acme/heavy",
		{ jobClass: "heavy" },
		NO_MIGRATIONS,
	);
	await activatePlugin(database, "acme/light", {}, NO_MIGRATIONS);
	await createWorkspace(database.sql, WORKSPACE);
	return database;
}

async function enqueue(
	database: FreshDatabase,
	id: string,
	name: string,
	version: string,
): Promise<void> {
	await database.sql`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at, plugin_version)
		VALUES (${id}, ${name}, '{}', ${WORKSPACE.id}, now(), now(), ${version})`;
}

// Stands in for a main process that started the active plugins.
async function announceActivePlugins(database: FreshDatabase): Promise<void> {
	await database.sql`
		INSERT INTO core.started_plugins (publisher, name, version, digest)
		SELECT publisher, name, version, digest FROM core.plugins WHERE active`;
}

function completedJob(entries: readonly LogEntry[]): unknown {
	return entries.at(-1)?.jobId;
}

describe("a Worker-Prozess beside the main process", () => {
	test(
		"runs the jobs of its Job-Klasse while the main process runs the rest",
		async () => {
			const database = await databaseWithHeavyAndLightPlugins();
			await enqueue(database, HEAVY_JOB, "acme/heavy.run", "1.0.0");
			await enqueue(database, LIGHT_JOB, "acme/light.run", "1.0.0");
			const main = spawnProcess(database, { WORKER_JOB_CLASSES: "heavy" });
			const worker = spawnProcess(database, HEAVY_WORKER);

			const [mainRan, workerRan] = await Promise.all([
				main.log.until("job completed"),
				worker.log.until("job completed"),
			]);

			expect(completedJob(mainRan)).toBe(LIGHT_JOB);
			expect(completedJob(workerRan)).toBe(HEAVY_JOB);
		},
		PROCESSES_TIMEOUT_MS,
	);

	test(
		"runs every job in the main process without a Worker-Prozess",
		async () => {
			const database = await databaseWithHeavyAndLightPlugins();
			await enqueue(database, HEAVY_JOB, "acme/heavy.run", "1.0.0");
			const main = spawnProcess(database, {});

			const ran = await main.log.until("job completed");

			expect(completedJob(ran)).toBe(HEAVY_JOB);
		},
		PROCESSES_TIMEOUT_MS,
	);
});

describe("a Worker-Prozess", () => {
	test(
		"takes no job of a plugin version other than the one it loaded",
		async () => {
			const database = await databaseWithHeavyAndLightPlugins();
			await enqueue(database, EARLIER_HEAVY_JOB, "acme/heavy.run", "0.9.0");
			await enqueue(database, HEAVY_JOB, "acme/heavy.run", "1.0.0");
			await announceActivePlugins(database);
			const worker = spawnProcess(database, HEAVY_WORKER);

			const ran = await worker.log.until("job completed");

			expect(completedJob(ran)).toBe(HEAVY_JOB);
			expect([
				...(await database.sql`SELECT state FROM core.jobs WHERE id = ${EARLIER_HEAVY_JOB}`),
			]).toEqual([{ state: "pending" }]);
		},
		PROCESSES_TIMEOUT_MS,
	);

	test(
		"shuts down in order once the active plugins change",
		async () => {
			const database = await databaseWithHeavyAndLightPlugins();
			await announceActivePlugins(database);
			const worker = spawnProcess(database, HEAVY_WORKER);
			await worker.log.until("instance started");

			await database.sql.begin(async (transaction) => {
				await transaction`UPDATE core.plugins SET active = false WHERE name = 'light'`;
				await transaction`SELECT pg_notify('core_installed_plugins', '')`;
			});

			await worker.log.until("active plugins changed, shutting down worker");
			expect(await worker.process.exited).toBe(0);
		},
		PROCESSES_TIMEOUT_MS,
	);

	test(
		"waits for the main process instead of migrating the core schema",
		async () => {
			const database = await createFreshDatabase();
			databases.push(database);
			const worker = spawnProcess(database, HEAVY_WORKER);
			await worker.log.until(
				"waiting for the main process to start the active plugins",
			);

			worker.process.kill("SIGTERM");

			expect(await worker.process.exited).toBe(0);
			expect([
				...(await database.sql`SELECT to_regclass('core.migrations') AS migrations`),
			]).toEqual([{ migrations: null }]);
		},
		PROCESSES_TIMEOUT_MS,
	);

	test(
		"takes no snapshot of an updated plugin",
		async () => {
			const database = await databaseWithHeavyAndLightPlugins();
			await database.sql`
				UPDATE core.plugins
				SET replaced_version = '0.9.0', replaced_digest = digest, replaced_artifact = artifact
				WHERE name = 'heavy'`;
			await announceActivePlugins(database);
			const worker = spawnProcess(database, HEAVY_WORKER);

			await worker.log.until("instance started");

			expect([
				...(await database.sql`SELECT count(*)::int AS snapshots FROM core.plugin_snapshots`),
			]).toEqual([{ snapshots: 0 }]);
			expect([
				...(await database.sql`SELECT replaced_version FROM core.plugins WHERE name = 'heavy'`),
			]).toEqual([{ replaced_version: "0.9.0" }]);
		},
		PROCESSES_TIMEOUT_MS,
	);

	test(
		"applies no plugin migration the main process has not applied",
		async () => {
			const database = await createFreshDatabase();
			databases.push(database);
			await markActivePlugins(database, sourcesDirectory, []);
			await activatePlugin(
				database,
				"acme/heavy",
				{ jobClass: "heavy", capabilities: ["database"] },
				[HEAVY_MIGRATION],
			);
			await createWorkspace(database.sql, WORKSPACE);
			await enqueue(database, HEAVY_JOB, "acme/heavy.run", "1.0.0");
			await announceActivePlugins(database);
			const worker = spawnProcess(database, HEAVY_WORKER);

			const started = await worker.log.until("plugins started");

			expect(started.at(-1)?.notLoaded).toEqual(["acme/heavy"]);
			expect([
				...(await database.sql`SELECT to_regclass('plugin_acme__heavy.reports') AS reports`),
			]).toEqual([{ reports: null }]);
			expect([
				...(await database.sql`SELECT state FROM core.jobs WHERE id = ${HEAVY_JOB}`),
			]).toEqual([{ state: "pending" }]);
		},
		PROCESSES_TIMEOUT_MS,
	);
});
