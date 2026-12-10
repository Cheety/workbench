import { afterEach, describe, expect, test } from "bun:test";
import { defineJob } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { enqueueJob } from "./job-queue.ts";
import { type JobPlugin, readJobs, registerJobs } from "./job-registry.ts";
import { createLogger } from "./logger.ts";
import { pluginOwner } from "./owner.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	announceStartedPlugins,
	type LoadedPlugin,
	type MainProcessWatch,
	notifyInstalledPluginsChanged,
	readActivePlugins,
	watchMainProcess,
} from "./started-plugins.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { createWorkspace } from "./workspaces.ts";

const NOW = new Date("2026-12-01T08:00:00.000Z");
const WORKSPACE = "00000000-0000-4000-a000-000000000001";
const JOB = "00000000-0000-4000-b000-000000000001";
const NOT_STOPPED = new AbortController().signal;

const MAILER_1_0: LoadedPlugin = {
	plugin: "acme/mailer",
	version: "1.0.0",
	digest: "1".repeat(64),
};
const MAILER_2_0: LoadedPlugin = {
	plugin: "acme/mailer",
	version: "2.0.0",
	digest: "2".repeat(64),
};
const GALLERY: LoadedPlugin = {
	plugin: "acme/gallery",
	version: "1.0.0",
	digest: "3".repeat(64),
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freshDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	return database;
}

async function migrate(database: FreshDatabase): Promise<void> {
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
		NOT_STOPPED,
	);
}

async function migratedDatabase(): Promise<FreshDatabase> {
	const database = await freshDatabase();
	await migrate(database);
	return database;
}

async function activate(sql: SQL, loaded: LoadedPlugin): Promise<void> {
	const [publisher, name] = loaded.plugin.split("/");
	await sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES (${publisher}, ${name}, ${loaded.version}, ${loaded.digest}, 'added', true, ${new Uint8Array([1])}, ${NOW})
		ON CONFLICT (publisher, name) DO UPDATE
		SET version = excluded.version, digest = excluded.digest, active = true`;
}

async function deactivate(sql: SQL, loaded: LoadedPlugin): Promise<void> {
	const [publisher, name] = loaded.plugin.split("/");
	await sql`
		UPDATE core.plugins SET active = false
		WHERE publisher = ${publisher} AND name = ${name}`;
}

function mailerJobs(plugin: JobPlugin) {
	return registerJobs(
		readJobs(pluginOwner(plugin.name), {
			jobs: [sendingReminders()],
			cronJobs: undefined,
		}).value,
		[plugin],
	);
}

function sendingReminders() {
	return defineJob({
		name: "sendReminder",
		payload: z.object({ cardId: z.string() }),
		maxAttempts: 3,
		run: async () => {},
	});
}

async function enqueueReminder(sql: SQL, plugin: JobPlugin): Promise<void> {
	await createWorkspace(sql, { id: WORKSPACE, name: "Alpha", createdAt: NOW });
	await sql.begin((transaction) =>
		enqueueJob(transaction, mailerJobs(plugin), {
			id: JOB,
			owner: pluginOwner(plugin.name),
			definition: sendingReminders(),
			payload: { cardId: "card-1" },
			enqueuedAt: NOW,
			workspace: WORKSPACE,
			trigger: null,
		}),
	);
}

const WAITING = "waiting for the main process to start the active plugins";

async function watching(database: FreshDatabase): Promise<{
	readonly watch: MainProcessWatch;
	readonly waitingLogged: Promise<void>;
}> {
	const waitingLogged = Promise.withResolvers<void>();
	const logger = createLogger({
		level: "debug",
		now: () => NOW,
		write: (line) => {
			if (JSON.parse(line).message === WAITING) waitingLogged.resolve();
		},
	});
	const watch = await watchMainProcess(database.sql, {
		coreMigrationsDirectory: CORE_MIGRATIONS_DIRECTORY,
		logger,
	});
	cleanups.push(() => watch.stop());
	return { watch, waitingLogged: waitingLogged.promise };
}

describe("announcing the started plugins", () => {
	test("records the plugins the main process started", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_1_0);

		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);

		expect([
			...(await database.sql`SELECT publisher, name, version, digest FROM core.started_plugins`),
		]).toEqual([
			{
				publisher: "acme",
				name: "mailer",
				version: "1.0.0",
				digest: MAILER_1_0.digest,
			},
		]);
	});

	test("stamps a pending job of an updated plugin with the started version", async () => {
		const database = await migratedDatabase();
		await enqueueReminder(database.sql, {
			name: "acme/mailer",
			version: "1.0.0",
			jobClass: null,
		});

		await announceStartedPlugins(
			database.sql,
			[MAILER_2_0],
			mailerJobs({ name: "acme/mailer", version: "2.0.0", jobClass: null }),
		);

		expect([
			...(await database.sql`SELECT plugin_version FROM core.jobs`),
		]).toEqual([{ plugin_version: "2.0.0" }]);
	});
});

describe("a Worker-Prozess waiting for the main process", () => {
	test("returns the active plugins once the main process announced them", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_1_0);
		const { watch, waitingLogged } = await watching(database);
		const waiting = watch.untilPluginsStarted(NOT_STOPPED);
		await waitingLogged;

		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);

		expect(await waiting).toEqual([MAILER_1_0]);
	});

	test("keeps waiting while the started plugins differ from the active ones", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_2_0);
		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);
		const { watch, waitingLogged } = await watching(database);
		const stop = new AbortController();
		const waiting = watch.untilPluginsStarted(stop.signal);
		await waitingLogged;

		stop.abort();

		expect(await waiting).toBe("stopped");
	});

	test("waits on a database the main process has not migrated yet", async () => {
		const database = await freshDatabase();
		const { watch, waitingLogged } = await watching(database);
		const stop = new AbortController();
		const waiting = watch.untilPluginsStarted(stop.signal);
		await waitingLogged;

		stop.abort();

		expect(await waiting).toBe("stopped");
		expect([
			...(await database.sql`SELECT to_regclass('core.migrations') AS migrations`),
		]).toEqual([{ migrations: null }]);
	});
});

describe("a Worker-Prozess watching the active plugins", () => {
	test("learns that a plugin it loaded was deactivated", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_1_0);
		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);
		const { watch } = await watching(database);
		const changed = Promise.withResolvers<readonly LoadedPlugin[]>();
		watch.whenActivePluginsDiffer([MAILER_1_0], changed.resolve);

		await database.sql.begin(async (transaction) => {
			await deactivate(transaction, MAILER_1_0);
			await notifyInstalledPluginsChanged(transaction);
		});

		expect(await changed.promise).toEqual([]);
	});

	test("ignores a notification while the active plugins are the loaded ones", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_1_0);
		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);
		const { watch } = await watching(database);
		const changed = Promise.withResolvers<readonly LoadedPlugin[]>();
		watch.whenActivePluginsDiffer([MAILER_1_0], changed.resolve);
		await notifyInstalledPluginsChanged(database.sql);

		await database.sql.begin(async (transaction) => {
			await activate(transaction, GALLERY);
			await notifyInstalledPluginsChanged(transaction);
		});

		expect(await changed.promise).toEqual([GALLERY, MAILER_1_0]);
	});

	test("learns that it loaded other plugins than the main process started", async () => {
		const database = await migratedDatabase();
		await activate(database.sql, MAILER_1_0);
		await announceStartedPlugins(
			database.sql,
			[MAILER_1_0],
			registerJobs([], []),
		);
		const { watch } = await watching(database);
		await watch.untilPluginsStarted(NOT_STOPPED);
		await database.sql.begin(async (transaction) => {
			await activate(transaction, MAILER_2_0);
			await notifyInstalledPluginsChanged(transaction);
		});
		const loaded = await readActivePlugins(database.sql);
		const changed = Promise.withResolvers<readonly LoadedPlugin[]>();

		watch.whenActivePluginsDiffer(loaded, changed.resolve);

		expect(await changed.promise).toEqual([MAILER_2_0]);
	});
});
