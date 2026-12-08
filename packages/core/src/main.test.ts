import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Glob, type Subprocess, type TCPSocketListener } from "bun";
import { z } from "zod";
import { SOURCE_FILE } from "./artifact-format.ts";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import { grantMembership } from "./memberships.ts";
import { roleName } from "./role-name.ts";
import { CORE_MIGRATIONS_DIRECTORY } from "./schema-migrations.ts";
import { markActivePlugins } from "./testing/installed-plugins.ts";
import { mcpTestbed } from "./testing/mcp-testbed.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
	TEST_DATABASE_URL,
} from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";
import { createWorkspace } from "./workspaces.ts";

const MAIN = new URL("./main.ts", import.meta.url).pathname;
const REPOSITORY = new URL("../../../", import.meta.url).pathname;
const CREATE_SERVICE_ACCOUNT = new URL(
	"./create-service-account.ts",
	import.meta.url,
).pathname;
const REFERENCE_MIGRATIONS_DIRECTORY = new URL(
	"../../plugin-reference/migrations/",
	import.meta.url,
).pathname;

const REFERENCE_SCHEMA = "plugin_workbench__reference";

const COMMAND_LINE = new URL("./cli.ts", import.meta.url).pathname;

async function runCommandLine(
	args: readonly string[],
	instance: { readonly url: string; readonly token: string },
): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "workbench-cli-home-"));
	temporaryDirectories.push(home);
	const command = Bun.spawn([process.execPath, COMMAND_LINE, ...args], {
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			WORKBENCH_URL: instance.url,
			WORKBENCH_TOKEN: instance.token,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		command.exited,
		new Response(command.stdout).text(),
		new Response(command.stderr).text(),
	]);
	if (exitCode !== 0)
		throw new Error(`the command line ended with ${exitCode}: ${stderr}`);
	return stdout;
}

async function referenceMigrationsOnDisk(): Promise<string[]> {
	const names = await Array.fromAsync(
		new Glob("*.sql").scan(REFERENCE_MIGRATIONS_DIRECTORY),
	);
	return names.toSorted();
}

const instances: Subprocess[] = [];
const databases: FreshDatabase[] = [];
let occupiedPort: TCPSocketListener | undefined;
let openGate: PostgresGate | undefined;
const temporaryDirectories: string[] = [];
let sourcesDirectory = "";

const mcp = mcpTestbed();

beforeAll(async () => {
	sourcesDirectory = await mkdtemp(join(tmpdir(), "workbench-sources-"));
	await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory });
});

afterAll(async () => {
	await rm(sourcesDirectory, { recursive: true, force: true });
});

afterEach(async () => {
	await mcp.tearDown();
	for (const instance of instances.splice(0)) {
		instance.kill("SIGKILL");
		await instance.exited;
	}
	occupiedPort?.stop(true);
	occupiedPort = undefined;
	openGate?.close();
	openGate = undefined;
	for (const database of databases.splice(0)) await database.drop();
	for (const directory of temporaryDirectories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

async function freshDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
	return database;
}

const installedPluginRows = z.array(
	z.object({
		plugin: z.string(),
		digest: z.string(),
		active: z.boolean(),
		installed_at: z.date(),
	}),
);

async function installedPlugins(database: FreshDatabase) {
	return installedPluginRows.parse([
		...(await database.sql`
			SELECT publisher || '/' || name AS plugin, digest, active, installed_at
			FROM core.plugins ORDER BY publisher, name`),
	]);
}

function spawnInstance(env: Record<string, string>) {
	const cacheDirectory = mkdtempSync(join(tmpdir(), "workbench-plugin-cache-"));
	temporaryDirectories.push(cacheDirectory);
	const instance = Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			BUILT_IN_SOURCES_DIRECTORY: sourcesDirectory,
			PLUGIN_CACHE_DIRECTORY: cacheDirectory,
			...env,
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	instances.push(instance);
	return instance;
}

function occupyPort(): number {
	occupiedPort = Bun.listen({
		hostname: "0.0.0.0",
		port: 0,
		socket: { data() {} },
	});
	return occupiedPort.port;
}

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
	const collect = async (lastMessage?: string): Promise<LogEntry[]> => {
		const entries: LogEntry[] = [];
		for (;;) {
			const entry = await nextEntry();
			if (entry === undefined) {
				if (lastMessage === undefined) return entries;
				throw new Error(
					`log ended before "${lastMessage}": ${JSON.stringify(entries)}`,
				);
			}
			entries.push(entry);
			if (entry.message === lastMessage) return entries;
		}
	};
	return {
		until: (message: string) => collect(message),
		rest: () => collect(),
	};
}

const WORKSPACE = {
	id: "00000000-0000-4000-8000-00000000aaaa",
	name: "Alpha",
	createdAt: new Date("2026-11-26T08:00:00.000Z"),
};

async function operatorTokenOfOwner(database: FreshDatabase): Promise<string> {
	const command = Bun.spawn(
		[
			process.execPath,
			CREATE_SERVICE_ACCOUNT,
			"--name",
			"agent",
			"--valid-days",
			"1",
		],
		{
			env: {
				PATH: process.env.PATH ?? "",
				DATABASE_URL: database.url,
				SECRETS_KEY: TEST_SECRETS_KEY,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const { serviceAccount, token } = z
		.object({ serviceAccount: z.string(), token: z.string() })
		.parse(JSON.parse(await new Response(command.stdout).text()));
	await createWorkspace(database.sql, WORKSPACE);
	await grantMembership(database.sql, {
		workspace: WORKSPACE.id,
		actor: { kind: "service_account", id: serviceAccount },
		role: roleName("owner"),
		createdAt: WORKSPACE.createdAt,
	});
	return token;
}

type InstanceAdmin = {
	readonly serviceAccount: string;
	readonly token: string;
};

async function instanceAdmin(database: FreshDatabase): Promise<InstanceAdmin> {
	const command = Bun.spawn(
		[
			process.execPath,
			CREATE_SERVICE_ACCOUNT,
			"--name",
			"admin",
			"--valid-days",
			"1",
		],
		{
			env: {
				PATH: process.env.PATH ?? "",
				DATABASE_URL: database.url,
				SECRETS_KEY: TEST_SECRETS_KEY,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	return z
		.object({ serviceAccount: z.string(), token: z.string() })
		.parse(JSON.parse(await new Response(command.stdout).text()));
}

function serverStarted(entries: readonly LogEntry[]): LogEntry {
	const entry = entries.find(({ message }) => message === "server started");
	if (entry === undefined)
		throw new Error(`no "server started" in ${JSON.stringify(entries)}`);
	return entry;
}

function pluginsStarted(entries: readonly LogEntry[]): LogEntry {
	const entry = entries.find(({ message }) => message === "plugins started");
	if (entry === undefined)
		throw new Error(`no "plugins started" in ${JSON.stringify(entries)}`);
	return entry;
}

function instanceAdminEnvironment(
	database: FreshDatabase,
	admin: InstanceAdmin,
): Record<string, string> {
	return {
		DATABASE_URL: database.url,
		SECRETS_KEY: TEST_SECRETS_KEY,
		PORT: "0",
		INSTANCE_ADMIN_SERVICE_ACCOUNTS: admin.serviceAccount,
	};
}

async function startInstance(env: Record<string, string>) {
	const instance = spawnInstance(env);
	const log = readLog(instance.stdout);
	const startup = await log.until("instance started");
	const url = `http://127.0.0.1:${serverStarted(startup).port}`;
	return { instance, log, startup, url };
}

const pluginList = z.object({
	plugins: z.array(z.object({ name: z.string() })),
});

async function loadedPlugins(url: string, token: string): Promise<string[]> {
	const response = await fetch(`${url}/api/plugins`, {
		headers: { Authorization: `Bearer ${token}` },
	});
	return pluginList
		.parse(await response.json())
		.plugins.map(({ name }) => name);
}

async function restartOverHttp(url: string, token: string): Promise<unknown> {
	const response = await fetch(`${url}/api/operations/core.restartInstance`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: JSON.stringify({}),
	});
	return response.json();
}

describe("instance start", () => {
	test("aborts and names the variable when a required one is missing", async () => {
		const instance = spawnInstance({});

		const exitCode = await instance.exited;
		const stderr = await new Response(instance.stderr).text();

		expect(exitCode).toBe(1);
		expect(JSON.parse(stderr)).toMatchObject({
			level: "error",
			message: "invalid configuration, not starting",
			issues: [
				{ variable: "DATABASE_URL", problem: "is required" },
				{ variable: "SECRETS_KEY", problem: "is required" },
			],
		});
	});

	test("aborts before touching the database when the secrets key is missing", async () => {
		const database = await freshDatabase();
		const instance = spawnInstance({ DATABASE_URL: database.url });

		const exitCode = await instance.exited;
		const stderr = await new Response(instance.stderr).text();
		const [{ count }] = await database.sql`
			SELECT count(*)::int AS count FROM pg_namespace WHERE nspname = 'core'`;

		expect(exitCode).toBe(1);
		expect(JSON.parse(stderr)).toMatchObject({
			level: "error",
			message: "invalid configuration, not starting",
			issues: [{ variable: "SECRETS_KEY", problem: "is required" }],
		});
		expect(count).toBe(0);
	});

	test("aborts without printing the value of an invalid secret", async () => {
		const instance = spawnInstance({
			DATABASE_URL: "mysql://workbench:s3cr3t-pass@db.internal/workbench",
			PORT: "not-a-port",
		});

		const exitCode = await instance.exited;
		const output =
			(await new Response(instance.stderr).text()) +
			(await new Response(instance.stdout).text());

		expect(exitCode).toBe(1);
		expect(output).toContain("DATABASE_URL");
		expect(output).toContain("PORT");
		expect(output).not.toContain("s3cr3t-pass");
	});

	test("aborts with one log entry and no internals when the port is in use", async () => {
		const port = occupyPort();
		const instance = spawnInstance({
			DATABASE_URL: TEST_DATABASE_URL,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: String(port),
		});

		const exitCode = await instance.exited;
		const stdout = await new Response(instance.stdout).text();
		const stderr = await new Response(instance.stderr).text();

		expect(exitCode).toBe(1);
		expect(stderr).toBe("");
		expect(
			stdout
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual([
			expect.objectContaining({
				level: "error",
				message: "server failed to start",
				port,
				reason: "EADDRINUSE",
			}),
		]);
	});

	test("serves health checks and shuts down cleanly on SIGTERM", async () => {
		const database = await freshDatabase();
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);
		const started = serverStarted(await log.until("instance started"));

		const ready = await fetch(`http://127.0.0.1:${started.port}/health/ready`);
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;

		expect(started).toMatchObject({ level: "info", port: expect.any(Number) });
		expect(ready.status).toBe(200);
		expect(ready.headers.get("X-Correlation-ID")).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
		expect(exitCode).toBe(0);
	});
});

describe("the client bundle of an instance", () => {
	test("is reported missing for an empty CLIENT_DIRECTORY, while the API runs", async () => {
		const database = await freshDatabase();
		const clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));
		temporaryDirectories.push(clientDirectory);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			CLIENT_DIRECTORY: clientDirectory,
		});

		const entries = await readLog(instance.stdout).until("instance started");

		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "client bundle missing",
				directory: clientDirectory,
			}),
		);
		const { port } = serverStarted(entries);
		const shell = await fetch(`http://127.0.0.1:${port}/`);
		expect(shell.status).toBe(404);
	});
});

const offeredSourceSchema = z.object({
	plugins: z.array(z.object({ id: z.string() })),
});

async function pluginsOffered(): Promise<string[]> {
	const source = offeredSourceSchema.parse(
		await Bun.file(join(sourcesDirectory, "workbench", SOURCE_FILE)).json(),
	);
	return source.plugins.map(({ id }) => id).toSorted();
}

describe("built-in sources of an instance", () => {
	test("are reported missing for an absent BUILT_IN_SOURCES_DIRECTORY, while the API runs", async () => {
		const database = await freshDatabase();
		const absent = join(tmpdir(), `workbench-absent-${crypto.randomUUID()}`);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			BUILT_IN_SOURCES_DIRECTORY: absent,
		});

		const entries = await readLog(instance.stdout).until("instance started");
		const live = await fetch(
			`http://127.0.0.1:${serverStarted(entries).port}/health/live`,
		);

		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "built-in sources missing",
				directory: absent,
			}),
		);
		expect(live.status).toBe(200);
	});

	test("abort the start when the plugin cache cannot be written", async () => {
		const database = await freshDatabase();
		const directory = await mkdtemp(join(tmpdir(), "workbench-cache-"));
		temporaryDirectories.push(directory);
		const notADirectory = join(directory, "file");
		await writeFile(notADirectory, "");
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			PLUGIN_CACHE_DIRECTORY: notADirectory,
		});

		const exitCode = await instance.exited;
		const entries = await readLog(instance.stdout).rest();

		expect(exitCode).toBe(1);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin cache unusable",
				cacheDirectory: notADirectory,
				reason: "EEXIST",
				error: expect.objectContaining({ name: "Error" }),
			}),
		);
	});
});

describe("plugins of an instance", () => {
	test("are installed from the built-in source on the first start, with exactly the essential ones active whatever PLUGINS names", async () => {
		const database = await freshDatabase();
		const offered = await pluginsOffered();
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			PLUGINS: "workbench/reference",
		});

		const startup = await readLog(instance.stdout).until("plugins started");

		const installed = await installedPlugins(database);
		expect(offered).toEqual(
			expect.arrayContaining([
				"workbench/default-layout",
				"workbench/reference",
				"workbench/tasks",
			]),
		);
		expect(installed.map(({ plugin }) => plugin)).toEqual(offered);
		expect(
			installed.filter(({ active }) => active).map(({ plugin }) => plugin),
		).toEqual(["workbench/default-layout"]);
		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "plugins installed",
				plugins: offered,
				active: ["workbench/default-layout"],
			}),
		);
		expect(startup.at(-1)).toMatchObject({
			active: ["workbench/default-layout"],
			notLoaded: [],
		});
	});

	test("are not installed again on a later start, which activates the plugins marked active from their stored artifacts", async () => {
		const database = await freshDatabase();
		const env = {
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		};
		const first = spawnInstance(env);
		await readLog(first.stdout).until("plugins started");
		first.kill("SIGTERM");
		await first.exited;
		await database.sql`
			UPDATE core.plugins SET active = true
			WHERE publisher = 'workbench' AND name = 'reference'`;
		const installedBefore = await installedPlugins(database);
		const second = spawnInstance({
			...env,
			BUILT_IN_SOURCES_DIRECTORY: join(
				tmpdir(),
				`workbench-absent-${crypto.randomUUID()}`,
			),
		});

		const startup = await readLog(second.stdout).until("plugins started");

		const messages = startup.map((entry) => entry.message);
		expect(messages).not.toContain("plugins installed");
		expect(messages).not.toContain("built-in sources missing");
		expect(await installedPlugins(database)).toEqual(installedBefore);
		expect(startup).toContainEqual(
			expect.objectContaining({
				message: "plugin activated",
				plugin: "workbench/reference",
			}),
		);
		expect(startup.at(-1)).toMatchObject({
			active: ["workbench/default-layout", "workbench/reference"],
			notLoaded: [],
		});
	});

	test("deactivate on shutdown", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);

		await log.until("plugins started");
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;
		const shutdown = await log.rest();

		expect(shutdown).toContainEqual(
			expect.objectContaining({
				message: "plugin deactivated",
				plugin: "workbench/reference",
			}),
		);
		expect(exitCode).toBe(0);
	});

	test("stay loaded after the instance admin deactivates one on the command line, until a restart over HTTP unloads it", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/default-layout",
			"workbench/reference",
		]);
		const admin = await instanceAdmin(database);
		const env = instanceAdminEnvironment(database, admin);
		const first = await startInstance(env);
		const deactivated = await runCommandLine(
			[
				"core",
				"deactivate-plugin",
				"--input",
				JSON.stringify({ plugin: "workbench/reference" }),
			],
			{ url: first.url, token: admin.token },
		);
		const loadedBeforeRestart = await loadedPlugins(first.url, admin.token);
		const restartAnswer = await restartOverHttp(first.url, admin.token);
		const exitCode = await first.instance.exited;
		const shutdown = await first.log.rest();

		const second = await startInstance(env);

		expect(JSON.parse(deactivated)).toMatchObject({
			plugin: "workbench/reference",
			isMarkedActive: false,
			isRestartPending: true,
		});
		expect(loadedBeforeRestart).toEqual([
			"workbench/default-layout",
			"workbench/reference",
		]);
		expect(restartAnswer).toEqual({});
		expect(shutdown).toContainEqual(
			expect.objectContaining({
				message: "shutting down",
				reason: "restart",
			}),
		);
		expect(exitCode).toBe(0);
		expect(pluginsStarted(second.startup)).toMatchObject({
			active: ["workbench/default-layout"],
		});
		expect(await loadedPlugins(second.url, admin.token)).toEqual([
			"workbench/default-layout",
		]);
	});

	test("are not loaded after the instance admin activates one over HTTP, until a restart loads it", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/default-layout",
		]);
		const admin = await instanceAdmin(database);
		const env = instanceAdminEnvironment(database, admin);
		const first = await startInstance(env);
		const activated = await fetch(
			`${first.url}/api/operations/core.activatePlugin`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${admin.token}` },
				body: JSON.stringify({ plugin: "workbench/reference" }),
			},
		);
		const activateAnswer = await activated.json();
		const loadedBeforeRestart = await loadedPlugins(first.url, admin.token);
		await restartOverHttp(first.url, admin.token);
		await first.instance.exited;

		const second = await startInstance(env);

		expect(activateAnswer).toMatchObject({
			plugin: "workbench/reference",
			isMarkedActive: true,
			isRestartPending: true,
		});
		expect(loadedBeforeRestart).toEqual(["workbench/default-layout"]);
		expect(pluginsStarted(second.startup)).toMatchObject({
			active: ["workbench/default-layout", "workbench/reference"],
			notLoaded: [],
		});
		expect(await loadedPlugins(second.url, admin.token)).toEqual([
			"workbench/default-layout",
			"workbench/reference",
		]);
	});

	test("keep running and tell the operator why a plugin marked active was not loaded", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
			"workbench/tasks",
		]);
		await database.sql`
			UPDATE core.plugins SET artifact = artifact || '\\x00'::bytea
			WHERE publisher = 'workbench' AND name = 'tasks'`;
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});

		const startup = await readLog(instance.stdout).until("plugins started");
		const live = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/live`,
		);

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: "workbench/tasks",
				reason: "invalid_artifact",
				detail: expect.stringContaining("recorded when it was installed"),
			}),
		);
		expect(startup.at(-1)).toMatchObject({
			active: ["workbench/reference"],
			notLoaded: ["workbench/tasks"],
		});
		expect(live.status).toBe(200);
	});
});

describe("migrations at start", () => {
	test("create the tables of the reference plugin before reporting ready", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});

		const startup = await readLog(instance.stdout).until("instance started");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);

		const appliedToReference = startup
			.filter(
				(entry) =>
					entry.message === "migration applied" &&
					entry.schema === REFERENCE_SCHEMA,
			)
			.map((entry) => entry.migration);
		const referenceTables =
			await database.sql`SELECT table_name FROM information_schema.tables WHERE table_schema = ${REFERENCE_SCHEMA}`;
		expect(ready.status).toBe(200);
		expect(appliedToReference).toEqual(await referenceMigrationsOnDisk());
		expect(referenceTables).not.toBeEmpty();
		expect(
			await database.sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'core'`,
		).toContainEqual({ table_name: "migrations" });
	});

	test("apply each migration and install the built-in plugins once when two instances start against the same fresh database", async () => {
		const database = await freshDatabase();
		const env = {
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		};
		const first = spawnInstance(env);
		const second = spawnInstance(env);

		const startups = await Promise.all([
			readLog(first.stdout).until("instance started"),
			readLog(second.stdout).until("instance started"),
		]);

		const entries = startups.flat();
		const applied = entries
			.filter((entry) => entry.message === "migration applied")
			.map(({ schema, migration }) => ({ schema, migration }));
		const recorded = await database.sql<
			{ schema: string; migration: string }[]
		>`SELECT schema_name AS schema, migration FROM core.migrations ORDER BY schema_name COLLATE "C", migration COLLATE "C"`;
		const coreOnDisk = await Array.fromAsync(
			new Glob("*.sql").scan(CORE_MIGRATIONS_DIRECTORY),
		);
		expect(applied).toHaveLength(recorded.length);
		expect(applied).toEqual(expect.arrayContaining([...recorded]));
		expect([...recorded]).toEqual(
			coreOnDisk.toSorted().map((migration) => ({ schema: "core", migration })),
		);
		expect(
			entries.filter((entry) => entry.message === "plugins installed"),
		).toHaveLength(1);
		expect(await installedPlugins(database)).toHaveLength(
			(await pluginsOffered()).length,
		);
	});

	test("migrate nothing when the instance starts again", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const env = {
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		};
		const first = spawnInstance(env);
		const firstStartup = await readLog(first.stdout).until("instance started");
		first.kill("SIGTERM");
		await first.exited;
		const recordedBefore =
			await database.sql`SELECT schema_name, migration, applied_at FROM core.migrations ORDER BY schema_name, migration`;
		const second = spawnInstance(env);

		const secondStartup = await readLog(second.stdout).until(
			"instance started",
		);

		const recordedAfter =
			await database.sql`SELECT schema_name, migration, applied_at FROM core.migrations ORDER BY schema_name, migration`;
		expect(firstStartup.map((entry) => entry.message)).toContain(
			"migration applied",
		);
		expect(recordedBefore).not.toBeEmpty();
		expect(secondStartup.map((entry) => entry.message)).not.toContain(
			"migration applied",
		);
		expect(recordedAfter).toEqual(recordedBefore);
	});

	test("wait for an unreachable database, then migrate and report ready", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const gate = PostgresGate.create(database.url);
		openGate = gate;
		const instance = spawnInstance({
			DATABASE_URL: gate.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);
		const waiting = await log.until("database unreachable, retrying");
		const whileWaiting = await fetch(
			`http://127.0.0.1:${serverStarted(waiting).port}/health/ready`,
		);
		gate.forward();

		await log.until("instance started");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(waiting).port}/health/ready`,
		);

		expect(whileWaiting.status).toBe(503);
		expect(ready.status).toBe(200);
	});

	test("report not ready and log why when a migration fails", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const [firstMigration] = await referenceMigrationsOnDisk();
		await database.sql.begin(async (transaction) => {
			await transaction.unsafe(
				`CREATE SCHEMA ${REFERENCE_SCHEMA}; SET LOCAL search_path TO ${REFERENCE_SCHEMA}`,
			);
			await transaction.unsafe(
				await Bun.file(
					`${REFERENCE_MIGRATIONS_DIRECTORY}${firstMigration}`,
				).text(),
			);
		});
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});

		const startup = await readLog(instance.stdout).until(
			"instance failed to start",
		);
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "migration failed",
				schema: REFERENCE_SCHEMA,
				migration: firstMigration,
			}),
		);
		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: "workbench/reference",
				reason: "migration_failed",
			}),
		);
		expect(ready.status).toBe(503);
	});
});

describe("HTTP API of an instance", () => {
	test("runs the mutation and the query of the reference plugin for a token the operator created", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const token = await operatorTokenOfOwner(database);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);
		const started = serverStarted(await log.until("instance started"));
		const call = (operation: string, input: unknown) =>
			fetch(
				`http://127.0.0.1:${started.port}/api/workspaces/${WORKSPACE.id}/operations/${operation}`,
				{
					method: "POST",
					headers: { Authorization: `Bearer ${token}` },
					body: JSON.stringify(input),
				},
			);

		const created = await call("workbench/reference.createNote", {
			title: " Plan ",
		});
		const listed = await call("workbench/reference.listNotes", { limit: 10 });

		expect(created.status).toBe(200);
		const note = await created.json();
		expect(note).toMatchObject({ title: "Plan" });
		expect(listed.status).toBe(200);
		expect(await listed.json()).toEqual({ notes: [note] });
	});

	test("lets the instance admin the instance config names define a role with a right of the reference plugin", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const admin = await instanceAdmin(database);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			INSTANCE_ADMIN_SERVICE_ACCOUNTS: admin.serviceAccount,
		});
		const started = serverStarted(
			await readLog(instance.stdout).until("instance started"),
		);

		const defined = await fetch(
			`http://127.0.0.1:${started.port}/api/operations/core.defineRole`,
			{
				method: "POST",
				headers: { Authorization: `Bearer ${admin.token}` },
				body: JSON.stringify({
					name: "reader",
					rights: ["workbench/reference.note.read"],
				}),
			},
		);

		expect(await defined.json()).toEqual({
			name: "reader",
			rights: ["workbench/reference.note.read"],
		});
	});
});

describe("MCP endpoint of an instance", () => {
	test("offers the instance admin the tools that activate and deactivate plugins and restart the instance", async () => {
		const database = await freshDatabase();
		const admin = await instanceAdmin(database);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			INSTANCE_ADMIN_SERVICE_ACCOUNTS: admin.serviceAccount,
		});
		const started = serverStarted(
			await readLog(instance.stdout).until("instance started"),
		);
		const client = await mcp.connectedClient(
			`http://127.0.0.1:${started.port}`,
			admin.token,
		);

		const { tools } = await client.listTools();

		expect(tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining([
				"core_activatePlugin",
				"core_deactivatePlugin",
				"core_restartInstance",
			]),
		);
	});

	test("lists the tools of the reference plugin and runs one for a token the operator created", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		const token = await operatorTokenOfOwner(database);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);
		const started = serverStarted(await log.until("instance started"));
		const client = await mcp.connectedClient(
			`http://127.0.0.1:${started.port}`,
			token,
		);

		const { tools } = await client.listTools();
		const created = await client.callTool({
			name: "workbench__reference_createNote",
			arguments: { workspace: WORKSPACE.id, input: { title: " Plan " } },
		});

		expect(tools.map((tool) => tool.name)).toContain(
			"workbench__reference_createNote",
		);
		const { isError, content } = z
			.object({
				isError: z.boolean().optional(),
				content: z.tuple([
					z.object({ type: z.literal("text"), text: z.string() }),
				]),
			})
			.parse(created);
		expect(isError).toBeUndefined();
		expect(JSON.parse(content[0].text)).toMatchObject({ title: "Plan" });
	});
});
