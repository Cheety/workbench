import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorId, workspaceId } from "@workbench/sdk";
import { Glob, type Subprocess, type TCPSocketListener } from "bun";
import { z } from "zod";
import { type ArtifactDescription, SOURCE_FILE } from "./artifact-format.ts";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import { stagingDirectoryOf } from "./built-in-sources.ts";
import { grantMembership } from "./memberships.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { thisInstanceProcess } from "./plugin-cache.ts";
import { roleName } from "./role-name.ts";
import { CORE_MIGRATIONS_DIRECTORY } from "./schema-migrations.ts";
import { type FakeSource, startFakeSource } from "./testing/fake-source.ts";
import { markActivePlugins } from "./testing/installed-plugins.ts";
import { mcpTestbed } from "./testing/mcp-testbed.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
	TEST_DATABASE_URL,
} from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";
import { tarball } from "./testing/tarballs.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";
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
// Each start of a real instance process gets the default timeout of a test.
const START_TIMEOUT_MS = 5_000;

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
const fakeSources: FakeSource[] = [];
let sourcesDirectory = "";

const mcp = mcpTestbed();

beforeAll(async () => {
	sourcesDirectory = await mkdtemp(join(tmpdir(), "workbench-sources-"));
	expect(
		await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory }),
	).toEqual({ built: true });
});

afterAll(async () => {
	await rm(sourcesDirectory, { recursive: true, force: true });
});

afterEach(async () => {
	await mcp.tearDown();
	for (const source of fakeSources.splice(0)) await source.stop();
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

const logEntry = z.record(z.string(), z.unknown());
type LogEntry = z.infer<typeof logEntry>;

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
				return logEntry.parse(JSON.parse(line));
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
	id: workspaceId("00000000-0000-4000-8000-00000000aaaa"),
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
		actor: { kind: "service_account", id: actorId(serviceAccount) },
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

// The instance only ends; the next startInstance stands in for the restart
// policy of the container.
async function restartInstance(
	started: { readonly instance: Subprocess; readonly url: string },
	token: string,
): Promise<void> {
	await restartOverHttp(started.url, token);
	await started.instance.exited;
}

const GALLERY = "acme/gallery";

const GALLERY_VERSION = "1.0.0";

const GALLERY_ARTIFACT = "acme-gallery-1.0.0.tar.gz";

const GALLERY_PLUGIN = `const anything = {
	"~standard": {
		version: 1,
		vendor: "acme",
		validate: (value) => ({ value }),
		jsonSchema: { input: () => ({}), output: () => ({}) },
	},
};

const pictureAdded = { plugin: "${GALLERY}", name: "PictureAdded", version: 1, payload: anything };

const makeThumbnail = { name: "makeThumbnail", payload: anything, maxAttempts: 1, run: async () => {} };

export default {
	manifest: {
		name: "${GALLERY}",
		capabilities: ["database", "event:${GALLERY}.PictureAdded"],
	},
	rights: [{ name: "${GALLERY}.picture.add", defaultRoles: ["owner"] }],
	operations: [
		{
			name: "addPicture",
			kind: "mutation",
			target: "workspace",
			right: "${GALLERY}.picture.add",
			input: anything,
			output: anything,
			execute: async ({ id }, ctx) => {
				await ctx.sql\`INSERT INTO pictures (id) VALUES (\${id})\`;
				await ctx.objects.register([{ type: "picture", id, title: id }]);
				await ctx.publish(pictureAdded, { id });
				await ctx.enqueue(makeThumbnail, { id });
				return { id };
			},
		},
	],
	settings: [{ key: "columns", schema: anything, levels: ["instance", "workspace", "user"], default: 3 }],
	events: [pictureAdded],
	subscriptions: [{ event: pictureAdded, handle: async () => {} }],
	jobs: [makeThumbnail],
	linkTypes: [{ name: "${GALLERY}.similar-to" }],
	overrides: [{ kind: "view", target: "workbench/reference.notes", replacement: "pictures" }],
};
`;

function galleryArtifact(): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version: GALLERY_VERSION,
		essential: false,
		server: "server/plugin.js",
		migrations: ["migrations/0001_create_pictures.sql"],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: GALLERY_PLUGIN },
		{
			path: "migrations/0001_create_pictures.sql",
			content: "CREATE TABLE pictures (id text PRIMARY KEY);",
		},
	]);
}

function outdatedGalleryArtifact(): Uint8Array {
	const workbench = `<${WORKBENCH_VERSION}`;
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version: GALLERY_VERSION,
		essential: false,
		workbench,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${GALLERY}", workbench: "${workbench}" } };\n`,
		},
	]);
}

function startGallerySource(digest: string, artifact: Uint8Array): FakeSource {
	const source = startFakeSource();
	fakeSources.push(source);
	source.serve(GALLERY_ARTIFACT, artifact);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: [
				{
					id: GALLERY,
					version: GALLERY_VERSION,
					artifact: {
						url: source.urlOf(GALLERY_ARTIFACT).href,
						sha256: digest,
					},
				},
			],
			signature: null,
		}),
	);
	return source;
}

const GALLERY_UPDATE_VERSION = "2.0.0";

function galleryUpdateArtifact(): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version: GALLERY_UPDATE_VERSION,
		essential: false,
		server: "server/plugin.js",
		migrations: [
			"migrations/0001_create_pictures.sql",
			"migrations/0002_add_captions.sql",
		],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: GALLERY_PLUGIN },
		{
			path: "migrations/0001_create_pictures.sql",
			content: "CREATE TABLE pictures (id text PRIMARY KEY);",
		},
		{
			path: "migrations/0002_add_captions.sql",
			content: "ALTER TABLE pictures ADD COLUMN caption text;",
		},
	]);
}

function offerGalleryUpdate(source: FakeSource, artifact: Uint8Array): void {
	const path = `acme-gallery-${GALLERY_UPDATE_VERSION}.tar.gz`;
	source.serve(path, artifact);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: [
				{
					id: GALLERY,
					version: GALLERY_UPDATE_VERSION,
					artifact: {
						url: source.urlOf(path).href,
						sha256: sha256Of(artifact),
					},
				},
			],
			signature: null,
		}),
	);
}

const GALLERY_FIX_VERSION = "3.0.0";

const GALLERY_PLUGIN_FAILING_TO_ACTIVATE = GALLERY_PLUGIN.replace(
	"export default {",
	'export default {\n\tactivate: () => { throw new Error("gallery broken"); },',
);

type GalleryRelease = {
	readonly version: string;
	readonly server: string;
};

function galleryArtifactOf({ version, server }: GalleryRelease): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version,
		essential: false,
		server: "server/plugin.js",
		migrations: [
			"migrations/0001_create_pictures.sql",
			"migrations/0002_add_captions.sql",
		],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: server },
		{
			path: "migrations/0001_create_pictures.sql",
			content: "CREATE TABLE pictures (id text PRIMARY KEY);",
		},
		{
			path: "migrations/0002_add_captions.sql",
			content: "ALTER TABLE pictures ADD COLUMN caption text;",
		},
	]);
}

function offerGalleryVersion(
	source: FakeSource,
	version: string,
	artifact: Uint8Array,
): void {
	const path = `acme-gallery-${version}.tar.gz`;
	source.serve(path, artifact);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: [
				{
					id: GALLERY,
					version,
					artifact: {
						url: source.urlOf(path).href,
						sha256: sha256Of(artifact),
					},
				},
			],
			signature: null,
		}),
	);
}

async function succeeded(response: Promise<Response>): Promise<unknown> {
	const settled = await response;
	const body: unknown = await settled.json();
	if (!settled.ok)
		throw new Error(
			`the call answered ${settled.status}: ${JSON.stringify(body)}`,
		);
	return body;
}

function callInstanceOperation(
	url: string,
	token: string,
	operation: string,
	input: unknown,
): Promise<unknown> {
	return succeeded(
		fetch(`${url}/api/operations/${operation}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify(input),
		}),
	);
}

function callWorkspaceOperation(
	url: string,
	token: string,
	operation: string,
	input: unknown,
): Promise<unknown> {
	return succeeded(
		fetch(`${url}/api/workspaces/${WORKSPACE.id}/operations/${operation}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify(input),
		}),
	);
}

const pluginData = z.object({
	schemas: z.number(),
	migrations: z.number(),
	objects: z.number(),
	links: z.number(),
	instanceSettingValues: z.number(),
	workspaceSettingValues: z.number(),
	userSettingValues: z.number(),
	settingLocks: z.number(),
	jobs: z.number(),
	eventDeliveries: z.number(),
	overrideApprovals: z.number(),
	shortcuts: z.number(),
});

async function dataOf(database: FreshDatabase, plugin: string) {
	const [publisher, name] = plugin.split("/");
	const schema = `plugin_${publisher}__${name}`;
	const prefix = `${plugin}.`;
	const [counts] = await database.sql`
		SELECT
			(SELECT count(*) FROM pg_namespace WHERE nspname = ${schema})::int AS "schemas",
			(SELECT count(*) FROM core.migrations WHERE schema_name = ${schema})::int AS "migrations",
			(SELECT count(*) FROM core.objects WHERE plugin = ${plugin})::int AS "objects",
			(SELECT count(*) FROM core.links
				WHERE starts_with(link_type, ${prefix}) OR from_plugin = ${plugin} OR to_plugin = ${plugin})::int AS "links",
			(SELECT count(*) FROM core.instance_setting_values WHERE starts_with(setting, ${prefix}))::int AS "instanceSettingValues",
			(SELECT count(*) FROM core.workspace_setting_values WHERE starts_with(setting, ${prefix}))::int AS "workspaceSettingValues",
			(SELECT count(*) FROM core.user_setting_values WHERE starts_with(setting, ${prefix}))::int AS "userSettingValues",
			(SELECT count(*) FROM core.setting_locks WHERE starts_with(setting, ${prefix}))::int AS "settingLocks",
			(SELECT count(*) FROM core.jobs WHERE starts_with(name, ${prefix}))::int AS "jobs",
			(SELECT count(*) FROM core.event_deliveries WHERE subscriber = ${plugin})::int AS "eventDeliveries",
			(SELECT count(*) FROM core.override_approvals WHERE plugin = ${plugin})::int AS "overrideApprovals",
			(SELECT count(*) FROM core.shortcuts WHERE starts_with(command, ${prefix}))::int AS "shortcuts"`;
	return pluginData.parse(counts);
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
				.map((line): unknown => JSON.parse(line)),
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

	test("reports not ready, logs why, deactivates active plugins and exits with 1 on SIGTERM when the plugin service accounts cannot be provided", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/default-layout",
		]);
		await database.sql.unsafe(
			"ALTER TABLE core.service_accounts ADD CONSTRAINT reject_plugin_service_accounts CHECK (plugin IS NULL)",
		);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);

		const startup = await log.until("instance failed to start");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;
		const shutdown = await log.rest();

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "plugin_service_accounts_not_provided",
			}),
		);
		expect(ready.status).toBe(503);
		expect(shutdown).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "plugin deactivated",
				plugin: "workbench/default-layout",
			}),
		);
		expect(exitCode).toBe(1);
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

	test("lose the staging directory a crashed build left when the instance starts", async () => {
		const database = await freshDatabase();
		const sources = await mkdtemp(join(tmpdir(), "workbench-sources-"));
		temporaryDirectories.push(sources);
		const crashed = Bun.spawn([process.execPath, "--version"], {
			stdout: "ignore",
		});
		await crashed.exited;
		const staging = stagingDirectoryOf(sources, "acme", {
			...(await thisInstanceProcess()),
			pid: crashed.pid,
		});
		await mkdir(staging);
		await writeFile(join(staging, "acme-notes-1.2.0.tar.gz"), "partial");
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
			BUILT_IN_SOURCES_DIRECTORY: sources,
		});

		await readLog(instance.stdout).until("instance started");

		expect(await readdir(sources)).toEqual([]);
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

	test(
		"are not installed again on a later start, which activates the plugins marked active from their stored artifacts",
		async () => {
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
		},
		2 * START_TIMEOUT_MS,
	);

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

	test("keep the start, log why and deactivate on shutdown when the started artifacts cannot be remembered", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
		]);
		await database.sql.unsafe(
			"ALTER TABLE core.plugins ADD CONSTRAINT reject_started_digest CHECK (started_digest IS NULL) NOT VALID",
		);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);

		const startup = await log.until("instance started");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;
		const shutdown = await log.rest();

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "started artifacts not remembered",
			}),
		);
		expect(ready.status).toBe(200);
		expect(shutdown).toContainEqual(
			expect.objectContaining({
				message: "plugin deactivated",
				plugin: "workbench/reference",
			}),
		);
		expect(exitCode).toBe(0);
	});

	test(
		"stay loaded after the instance admin deactivates one on the command line, until a restart over HTTP unloads it",
		async () => {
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
		},
		2 * START_TIMEOUT_MS,
	);

	test(
		"are not loaded after the instance admin activates one over HTTP, until a restart loads it",
		async () => {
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
		},
		2 * START_TIMEOUT_MS,
	);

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

	test("load all but the one whose workbench range the updated instance no longer meets", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/reference",
			"workbench/tasks",
		]);
		const outdated = outdatedGalleryArtifact();
		const digest = sha256Of(outdated);
		const sourceId = crypto.randomUUID();
		await database.sql`
			INSERT INTO core.plugin_sources (id, publisher, url, offered, fetched_at, added_at)
			VALUES (${sourceId}, 'acme', 'https://example.org/source.json',
				${JSON.stringify([{ id: GALLERY, version: GALLERY_VERSION, description: null, requires: {}, optional: {}, sha256: digest }])}::text::jsonb,
				now(), now())`;
		await database.sql`
			INSERT INTO core.plugins (publisher, name, version, digest, source, source_id, active, artifact, installed_at)
			VALUES ('acme', 'gallery', ${GALLERY_VERSION}, ${digest}, 'added', ${sourceId}, true, ${outdated}, now())`;
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});

		const startup = await readLog(instance.stdout).until("plugins started");

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: GALLERY,
				reason: "incompatible_workbench",
				detail: expect.stringContaining(WORKBENCH_VERSION),
			}),
		);
		expect(startup.at(-1)).toMatchObject({
			active: ["workbench/reference", "workbench/tasks"],
			notLoaded: [GALLERY],
		});
	});

	test(
		"leave nothing of one behind once the instance admin uninstalled it with its data and restarted the instance, while another plugin keeps its data",
		async () => {
			const database = await freshDatabase();
			await markActivePlugins(database, sourcesDirectory, [
				"workbench/reference",
				"workbench/tasks",
			]);
			const admin = await instanceAdmin(database);
			await createWorkspace(database.sql, WORKSPACE);
			await grantMembership(database.sql, {
				workspace: WORKSPACE.id,
				actor: { kind: "service_account", id: actorId(admin.serviceAccount) },
				role: roleName("owner"),
				createdAt: WORKSPACE.createdAt,
			});
			const artifact = galleryArtifact();
			const digest = sha256Of(artifact);
			const source = startGallerySource(digest, artifact);
			const env = instanceAdminEnvironment(database, admin);
			const first = await startInstance(env);
			const asAdmin = (operation: string, input: unknown) =>
				callInstanceOperation(first.url, admin.token, operation, input);
			await asAdmin("core.addSource", { url: source.urlOf(SOURCE_FILE).href });
			await asAdmin("core.installPlugin", {
				plugin: GALLERY,
				version: GALLERY_VERSION,
				digest,
				isFullAccessAcknowledged: true,
			});
			await asAdmin("core.activatePlugin", { plugin: GALLERY });
			await restartInstance(first, admin.token);
			const second = await startInstance(env);
			const inInstance = (operation: string, input: unknown) =>
				callInstanceOperation(second.url, admin.token, operation, input);
			const inWorkspace = (operation: string, input: unknown) =>
				callWorkspaceOperation(second.url, admin.token, operation, input);
			await inWorkspace(`${GALLERY}.addPicture`, { id: "sunset" });
			await inWorkspace(`${GALLERY}.addPicture`, { id: "dawn" });
			const { id: chores } = z
				.object({ id: z.string() })
				.parse(
					await inWorkspace("workbench/tasks.createTask", { title: "Chores" }),
				);
			const { id: errands } = z
				.object({ id: z.string() })
				.parse(
					await inWorkspace("workbench/tasks.createTask", { title: "Errands" }),
				);
			const sunset = { plugin: GALLERY, type: "picture", id: "sunset" };
			const dawn = { plugin: GALLERY, type: "picture", id: "dawn" };
			const choresTask = {
				plugin: "workbench/tasks",
				type: "task",
				id: chores,
			};
			const errandsTask = {
				plugin: "workbench/tasks",
				type: "task",
				id: errands,
			};
			await inWorkspace("core.linkObjects", {
				from: sunset,
				to: dawn,
				type: `${GALLERY}.similar-to`,
			});
			await inWorkspace("core.linkObjects", {
				from: choresTask,
				to: sunset,
				type: "workbench/tasks.derived-from",
			});
			await inWorkspace("core.linkObjects", {
				from: choresTask,
				to: errandsTask,
				type: "workbench/tasks.derived-from",
			});
			await inWorkspace("core.linkObjects", {
				from: errandsTask,
				to: choresTask,
				type: `${GALLERY}.similar-to`,
			});
			await inInstance("core.setInstanceSetting", {
				setting: `${GALLERY}.columns`,
				value: 4,
			});
			await inWorkspace("core.setWorkspaceSetting", {
				setting: `${GALLERY}.columns`,
				value: 5,
			});
			await inInstance("core.setUserSetting", {
				setting: `${GALLERY}.columns`,
				value: 6,
			});
			await inInstance("core.lockSetting", { setting: `${GALLERY}.columns` });
			await inInstance("core.setInstanceSetting", {
				setting: "workbench/reference.noteOrder",
				value: "oldestFirst",
			});
			await inInstance("core.approveOverride", {
				plugin: GALLERY,
				kind: "view",
				target: "workbench/reference.notes",
			});
			await inInstance("core.setShortcut", {
				command: `${GALLERY}.addPicture`,
				shortcut: "Ctrl+G",
			});
			const galleryBefore = await dataOf(database, GALLERY);
			const tasksBefore = await dataOf(database, "workbench/tasks");
			const referenceBefore = await dataOf(database, "workbench/reference");
			await inInstance("core.uninstallPlugin", {
				plugin: GALLERY,
				data: "delete",
			});
			await restartInstance(second, admin.token);

			const third = await startInstance(env);

			const ready = await fetch(`${third.url}/health/ready`);
			expect(galleryBefore).toEqual({
				schemas: 1,
				migrations: 1,
				objects: 2,
				links: 3,
				instanceSettingValues: 1,
				workspaceSettingValues: 1,
				userSettingValues: 1,
				settingLocks: 1,
				jobs: 2,
				eventDeliveries: 2,
				overrideApprovals: 1,
				shortcuts: 1,
			});
			expect(await dataOf(database, GALLERY)).toEqual({
				schemas: 0,
				migrations: 0,
				objects: 0,
				links: 0,
				instanceSettingValues: 0,
				workspaceSettingValues: 0,
				userSettingValues: 0,
				settingLocks: 0,
				jobs: 0,
				eventDeliveries: 0,
				overrideApprovals: 0,
				shortcuts: 0,
			});
			expect(tasksBefore).toMatchObject({ schemas: 1, objects: 2, links: 3 });
			expect(await dataOf(database, "workbench/tasks")).toEqual({
				...tasksBefore,
				links: 1,
			});
			expect(referenceBefore).toMatchObject({
				schemas: 1,
				instanceSettingValues: 1,
			});
			expect(await dataOf(database, "workbench/reference")).toEqual(
				referenceBefore,
			);
			expect([
				...(await database.sql`SELECT plugin FROM core.plugin_data_deletions`),
			]).toEqual([]);
			expect(third.startup).toContainEqual(
				expect.objectContaining({
					message: "plugin data deleted",
					plugin: GALLERY,
				}),
			);
			expect(ready.status).toBe(200);
		},
		3 * START_TIMEOUT_MS,
	);

	test(
		"start one installed again after the instance admin uninstalled it with its data on a freshly migrated schema without its old data",
		async () => {
			const database = await freshDatabase();
			await markActivePlugins(database, sourcesDirectory, [
				"workbench/reference",
			]);
			const admin = await instanceAdmin(database);
			await createWorkspace(database.sql, WORKSPACE);
			await grantMembership(database.sql, {
				workspace: WORKSPACE.id,
				actor: { kind: "service_account", id: actorId(admin.serviceAccount) },
				role: roleName("owner"),
				createdAt: WORKSPACE.createdAt,
			});
			const artifact = galleryArtifact();
			const digest = sha256Of(artifact);
			const source = startGallerySource(digest, artifact);
			const installation = {
				plugin: GALLERY,
				version: GALLERY_VERSION,
				digest,
				isFullAccessAcknowledged: true,
			};
			const env = instanceAdminEnvironment(database, admin);
			const first = await startInstance(env);
			await callInstanceOperation(first.url, admin.token, "core.addSource", {
				url: source.urlOf(SOURCE_FILE).href,
			});
			await callInstanceOperation(
				first.url,
				admin.token,
				"core.installPlugin",
				installation,
			);
			await callInstanceOperation(
				first.url,
				admin.token,
				"core.activatePlugin",
				{
					plugin: GALLERY,
				},
			);
			await restartInstance(first, admin.token);
			const second = await startInstance(env);
			const inInstance = (operation: string, input: unknown) =>
				callInstanceOperation(second.url, admin.token, operation, input);
			await callWorkspaceOperation(
				second.url,
				admin.token,
				`${GALLERY}.addPicture`,
				{ id: "sunset" },
			);
			await inInstance("core.uninstallPlugin", {
				plugin: GALLERY,
				data: "delete",
			});
			await inInstance("core.installPlugin", installation);
			await inInstance("core.activatePlugin", { plugin: GALLERY });
			await restartInstance(second, admin.token);
			const third = await startInstance(env);

			const added = await callWorkspaceOperation(
				third.url,
				admin.token,
				`${GALLERY}.addPicture`,
				{ id: "sunset" },
			);

			expect({
				added,
				pictures: [
					...(await database.sql`SELECT id FROM plugin_acme__gallery.pictures`),
				],
				data: await dataOf(database, GALLERY),
			}).toMatchObject({
				added: { id: "sunset" },
				pictures: [{ id: "sunset" }],
				data: { schemas: 1, migrations: 1, objects: 1 },
			});
		},
		3 * START_TIMEOUT_MS,
	);

	test(
		"keep exactly one Snapshot of an updated plugin, taken before its new version migrates, when two instances start at once",
		async () => {
			const database = await freshDatabase();
			await markActivePlugins(database, sourcesDirectory, [
				"workbench/reference",
			]);
			const admin = await instanceAdmin(database);
			await createWorkspace(database.sql, WORKSPACE);
			await grantMembership(database.sql, {
				workspace: WORKSPACE.id,
				actor: { kind: "service_account", id: actorId(admin.serviceAccount) },
				role: roleName("owner"),
				createdAt: WORKSPACE.createdAt,
			});
			const artifact = galleryArtifact();
			const source = startGallerySource(sha256Of(artifact), artifact);
			const env = instanceAdminEnvironment(database, admin);
			const first = await startInstance(env);
			const inFirst = (operation: string, input: unknown) =>
				callInstanceOperation(first.url, admin.token, operation, input);
			await inFirst("core.addSource", { url: source.urlOf(SOURCE_FILE).href });
			await inFirst("core.installPlugin", {
				plugin: GALLERY,
				version: GALLERY_VERSION,
				digest: sha256Of(artifact),
				isFullAccessAcknowledged: true,
			});
			await inFirst("core.activatePlugin", { plugin: GALLERY });
			await restartInstance(first, admin.token);
			const second = await startInstance(env);
			const inSecond = (operation: string, input: unknown) =>
				callInstanceOperation(second.url, admin.token, operation, input);
			await callWorkspaceOperation(
				second.url,
				admin.token,
				`${GALLERY}.addPicture`,
				{ id: "sunset" },
			);
			const update = galleryUpdateArtifact();
			offerGalleryUpdate(source, update);
			await inSecond("core.checkForUpdates", {});
			await inSecond("core.updatePlugin", {
				plugin: GALLERY,
				version: GALLERY_UPDATE_VERSION,
				digest: sha256Of(update),
				isFullAccessAcknowledged: true,
			});
			const pending = await inSecond("core.getRestartStatus", {});
			await restartInstance(second, admin.token);

			const startups = await Promise.all([
				startInstance(env),
				startInstance(env),
			]);

			const entries = startups.flatMap(({ startup }) => startup);
			const snapshots = [
				...(await database.sql`
				SELECT snapshot.plugin, snapshot.version, snapshot.replaced_by_version, rows.content
				FROM core.plugin_snapshots snapshot
				JOIN core.plugin_snapshot_rows rows ON rows.snapshot_id = snapshot.id
				WHERE rows.relation = 'plugin_acme__gallery.pictures'`),
			];
			expect(pending).toMatchObject({
				isRestartPending: true,
				pendingPlugins: [{ plugin: GALLERY, isMarkedActive: true }],
			});
			expect(
				entries.filter(({ message }) => message === "plugin snapshot taken"),
			).toMatchObject([
				{
					plugin: GALLERY,
					version: GALLERY_VERSION,
					replacedBy: GALLERY_UPDATE_VERSION,
				},
			]);
			expect(
				entries.filter(
					({ message, migration }) =>
						message === "migration applied" &&
						migration === "0002_add_captions.sql",
				),
			).toHaveLength(1);
			expect(snapshots).toEqual([
				{
					plugin: GALLERY,
					version: GALLERY_VERSION,
					replaced_by_version: GALLERY_UPDATE_VERSION,
					content: { id: "sunset" },
				},
			]);
			expect([
				...(await database.sql`SELECT id, caption FROM plugin_acme__gallery.pictures`),
			]).toEqual([{ id: "sunset", caption: null }]);
		},
		4 * START_TIMEOUT_MS,
	);

	test(
		"label a Snapshot with the version that last started, not with an update that failed to load, and offer no downgrade to that update",
		async () => {
			const database = await freshDatabase();
			await markActivePlugins(database, sourcesDirectory, [
				"workbench/reference",
			]);
			const admin = await instanceAdmin(database);
			const artifact = galleryArtifact();
			const source = startGallerySource(sha256Of(artifact), artifact);
			const env = instanceAdminEnvironment(database, admin);
			const installing = await startInstance(env);
			const inInstalling = (operation: string, input: unknown) =>
				callInstanceOperation(installing.url, admin.token, operation, input);
			await inInstalling("core.addSource", {
				url: source.urlOf(SOURCE_FILE).href,
			});
			await inInstalling("core.installPlugin", {
				plugin: GALLERY,
				version: GALLERY_VERSION,
				digest: sha256Of(artifact),
				isFullAccessAcknowledged: true,
			});
			await inInstalling("core.activatePlugin", { plugin: GALLERY });
			await restartInstance(installing, admin.token);
			const installed = await startInstance(env);
			const failing = galleryArtifactOf({
				version: GALLERY_UPDATE_VERSION,
				server: GALLERY_PLUGIN_FAILING_TO_ACTIVATE,
			});
			offerGalleryVersion(source, GALLERY_UPDATE_VERSION, failing);
			await callInstanceOperation(
				installed.url,
				admin.token,
				"core.checkForUpdates",
				{},
			);
			await callInstanceOperation(
				installed.url,
				admin.token,
				"core.updatePlugin",
				{
					plugin: GALLERY,
					version: GALLERY_UPDATE_VERSION,
					digest: sha256Of(failing),
					isFullAccessAcknowledged: true,
				},
			);
			await restartInstance(installed, admin.token);
			const failed = await startInstance(env);
			const fixed = galleryArtifactOf({
				version: GALLERY_FIX_VERSION,
				server: GALLERY_PLUGIN,
			});
			offerGalleryVersion(source, GALLERY_FIX_VERSION, fixed);
			await callInstanceOperation(
				failed.url,
				admin.token,
				"core.checkForUpdates",
				{},
			);
			await callInstanceOperation(
				failed.url,
				admin.token,
				"core.updatePlugin",
				{
					plugin: GALLERY,
					version: GALLERY_FIX_VERSION,
					digest: sha256Of(fixed),
					isFullAccessAcknowledged: true,
				},
			);
			await restartInstance(failed, admin.token);

			const restarted = await startInstance(env);

			const listed = z
				.object({
					plugins: z.array(
						z.object({
							plugin: z.string(),
							downgrades: z.array(z.object({ version: z.string() })),
						}),
					),
				})
				.parse(
					await callInstanceOperation(
						restarted.url,
						admin.token,
						"core.listInstalledPlugins",
						{},
					),
				);
			expect({
				failedToLoad: failed.startup.filter(
					({ message, plugin }) =>
						message === "plugin not loaded" && plugin === GALLERY,
				),
				snapshots: [
					...(await database.sql`
						SELECT version, digest, replaced_by_version FROM core.plugin_snapshots
						WHERE plugin = ${GALLERY} ORDER BY id`),
				],
				downgrades: listed.plugins.find(({ plugin }) => plugin === GALLERY)
					?.downgrades,
			}).toMatchObject({
				failedToLoad: [{ reason: "activation_failed" }],
				snapshots: [
					{
						version: GALLERY_VERSION,
						digest: sha256Of(artifact),
						replaced_by_version: GALLERY_UPDATE_VERSION,
					},
				],
				downgrades: [{ version: GALLERY_VERSION }],
			});
		},
		6 * START_TIMEOUT_MS,
	);

	test(
		"put a downgraded plugin's schema and core rows back to its Snapshot and keep the data other plugins wrote since",
		async () => {
			const database = await freshDatabase();
			await markActivePlugins(database, sourcesDirectory, [
				"workbench/reference",
			]);
			const admin = await instanceAdmin(database);
			await createWorkspace(database.sql, WORKSPACE);
			await grantMembership(database.sql, {
				workspace: WORKSPACE.id,
				actor: { kind: "service_account", id: actorId(admin.serviceAccount) },
				role: roleName("owner"),
				createdAt: WORKSPACE.createdAt,
			});
			const artifact = galleryArtifact();
			const source = startGallerySource(sha256Of(artifact), artifact);
			const env = instanceAdminEnvironment(database, admin);
			const installing = await startInstance(env);
			const inInstalling = (operation: string, input: unknown) =>
				callInstanceOperation(installing.url, admin.token, operation, input);
			await inInstalling("core.addSource", {
				url: source.urlOf(SOURCE_FILE).href,
			});
			await inInstalling("core.installPlugin", {
				plugin: GALLERY,
				version: GALLERY_VERSION,
				digest: sha256Of(artifact),
				isFullAccessAcknowledged: true,
			});
			await inInstalling("core.activatePlugin", { plugin: GALLERY });
			await restartInstance(installing, admin.token);
			const installed = await startInstance(env);
			await callWorkspaceOperation(
				installed.url,
				admin.token,
				`${GALLERY}.addPicture`,
				{ id: "sunset" },
			);
			const update = galleryUpdateArtifact();
			offerGalleryUpdate(source, update);
			await callInstanceOperation(
				installed.url,
				admin.token,
				"core.checkForUpdates",
				{},
			);
			await callInstanceOperation(
				installed.url,
				admin.token,
				"core.updatePlugin",
				{
					plugin: GALLERY,
					version: GALLERY_UPDATE_VERSION,
					digest: sha256Of(update),
					isFullAccessAcknowledged: true,
				},
			);
			await restartInstance(installed, admin.token);
			const updated = await startInstance(env);
			await callWorkspaceOperation(
				updated.url,
				admin.token,
				`${GALLERY}.addPicture`,
				{ id: "noon" },
			);
			await database.sql`UPDATE plugin_acme__gallery.pictures SET caption = 'Evening'`;
			const note = z
				.object({ id: z.string() })
				.parse(
					await callWorkspaceOperation(
						updated.url,
						admin.token,
						"workbench/reference.createNote",
						{ title: "Plan" },
					),
				);
			const downgraded = await callInstanceOperation(
				updated.url,
				admin.token,
				"core.downgradePlugin",
				{
					plugin: GALLERY,
					version: GALLERY_VERSION,
					isDataLossAcknowledged: true,
				},
			);
			await restartInstance(updated, admin.token);

			const restarted = await startInstance(env);

			expect(downgraded).toMatchObject({
				plugin: GALLERY,
				version: GALLERY_VERSION,
				replacedVersion: GALLERY_UPDATE_VERSION,
			});
			expect(
				restarted.startup.filter(
					({ message }) => message === "plugin snapshot restored",
				),
			).toMatchObject([{ plugin: GALLERY, version: GALLERY_VERSION }]);
			expect([
				...(await database.sql`SELECT * FROM plugin_acme__gallery.pictures`),
			]).toEqual([{ id: "sunset" }]);
			expect([
				...(await database.sql`
				SELECT migration FROM core.migrations
				WHERE schema_name = 'plugin_acme__gallery'`),
			]).toEqual([{ migration: "0001_create_pictures.sql" }]);
			expect([
				...(await database.sql`
				SELECT id FROM core.objects WHERE plugin = ${GALLERY} ORDER BY id`),
			]).toEqual([{ id: "sunset" }]);
			expect([
				...(await database.sql`
				SELECT version, snapshot_to_restore FROM core.plugins
				WHERE publisher = 'acme' AND name = 'gallery'`),
			]).toEqual([{ version: GALLERY_VERSION, snapshot_to_restore: null }]);
			expect(await loadedPlugins(restarted.url, admin.token)).toContain(
				GALLERY,
			);
			expect([
				...(await database.sql`
				SELECT id FROM core.objects WHERE plugin = 'workbench/reference'`),
			]).toEqual([{ id: note.id }]);
		},
		4 * START_TIMEOUT_MS,
	);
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

	test(
		"apply each migration and install the built-in plugins once when two instances start against the same fresh database",
		async () => {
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
				coreOnDisk
					.toSorted()
					.map((migration) => ({ schema: "core", migration })),
			);
			expect(
				entries.filter((entry) => entry.message === "plugins installed"),
			).toHaveLength(1);
			expect(await installedPlugins(database)).toHaveLength(
				(await pluginsOffered()).length,
			);
		},
		2 * START_TIMEOUT_MS,
	);

	test(
		"migrate nothing when the instance starts again",
		async () => {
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
			const firstStartup = await readLog(first.stdout).until(
				"instance started",
			);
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
		},
		2 * START_TIMEOUT_MS,
	);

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

	test("report not ready, log why and exit with 1 on SIGTERM when a core migration fails", async () => {
		const database = await freshDatabase();
		await database.sql.unsafe(
			"CREATE SCHEMA core; CREATE TABLE core.workspaces (id uuid PRIMARY KEY)",
		);
		const instance = spawnInstance({
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
		});
		const log = readLog(instance.stdout);

		const startup = await log.until("instance failed to start");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "core_schema_not_migrated",
			}),
		);
		expect(ready.status).toBe(503);
		expect(exitCode).toBe(1);
	});

	test("report not ready, log why, deactivate active plugins and exit with 1 on SIGTERM when a plugin migration fails", async () => {
		const database = await freshDatabase();
		await markActivePlugins(database, sourcesDirectory, [
			"workbench/default-layout",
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
		const log = readLog(instance.stdout);

		const startup = await log.until("instance failed to start");
		const ready = await fetch(
			`http://127.0.0.1:${serverStarted(startup).port}/health/ready`,
		);
		instance.kill("SIGTERM");
		const exitCode = await instance.exited;
		const shutdown = await log.rest();

		expect(startup).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "plugin_schema_not_migrated",
				plugins: ["workbench/reference"],
			}),
		);
		expect(ready.status).toBe(503);
		expect(shutdown).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "plugin deactivated",
				plugin: "workbench/default-layout",
			}),
		);
		expect(exitCode).toBe(1);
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
