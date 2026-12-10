import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticateToken } from "./api-tokens.ts";
import {
	type ClientAssets,
	clientResponse,
	loadClientAssets,
	type PluginFiles,
} from "./client-assets.ts";
import { createCollabStore } from "./collab-documents.ts";
import { Secret } from "./config.ts";
import { NO_CONTRIBUTIONS } from "./contribution-registry.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { registerEvents } from "./event-registry.ts";
import { type SetTimer, setSystemTimer } from "./hook-timeout.ts";
import type { HttpApi } from "./http-api.ts";
import { registerJobs } from "./job-registry.ts";
import { createOperationPipeline } from "./operation-pipeline.ts";
import { registerOperations } from "./operation-registry.ts";
import { createPostgresCheck } from "./postgres.ts";
import { createRealtimeHub, type RealtimeHub } from "./realtime-hub.ts";
import {
	type RunningServer,
	type StartupStatus,
	startServer,
} from "./server.ts";
import { NO_SERVICES } from "./service-registry.ts";
import { createSessions } from "./sessions.ts";
import { NO_SETTINGS } from "./settings.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
} from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";

const PARALLEL_PROBES = 300;

const NOW = new Date("2026-11-26T08:00:00.000Z");

let running: RunningServer | undefined;
let openGate: PostgresGate | undefined;
let database: FreshDatabase | undefined;
let realtime: RealtimeHub | undefined;

let clientDirectory: string | undefined;

afterEach(async () => {
	if (clientDirectory !== undefined)
		await rm(clientDirectory, { recursive: true, force: true });
	clientDirectory = undefined;
	await running?.stop();
	running = undefined;
	await realtime?.stop();
	realtime = undefined;
	openGate?.close();
	openGate = undefined;
	await database?.drop();
	database = undefined;
});

async function startTestServer(
	startupStatus: StartupStatus = "started",
	client: ClientAssets | null = null,
	pluginFiles: PluginFiles = new Map(),
	stopTimer: SetTimer = setSystemTimer,
) {
	const gate = PostgresGate.create();
	openGate = gate;
	database = await createFreshDatabase();
	const { sql } = database;
	const { logger, entries } = recordingLogger();
	let nextId = 1;
	const operations = registerOperations([]);
	realtime = createRealtimeHub({
		sql,
		logger,
		setTimer: setSystemTimer,
		documents: createCollabStore({
			sql,
			events: registerEvents({ active: [CORE_EVENTS], notActive: [] }),
			startRolesGranting: () => new Set(),
			now: () => NOW,
			newId: () => crypto.randomUUID(),
			eventsCommitted: () => {},
		}),
	});
	const api: HttpApi = {
		authenticate: (token) => authenticateToken(sql, token, NOW),
		sessions: await createSessions({
			sql,
			now: () => NOW,
			newId: () => crypto.randomUUID(),
			newSessionToken: () => new Secret("wbs_test-session"),
		}),
		isInstanceAdmin: () => false,
		oidc: null,
		pipeline: createOperationPipeline({
			sql,
			registry: operations,
			settings: NO_SETTINGS,
			services: NO_SERVICES,
			contributions: NO_CONTRIBUTIONS,
			events: registerEvents({ active: [], notActive: [] }),
			now: () => NOW,
			newId: () => "00000000-0000-4000-8000-000000000001",
			newAuditEntryId: () => "00000000-0000-4000-a000-000000000001",
			newEventId: () => "00000000-0000-4000-e000-000000000001",
			eventsCommitted: () => {},
			jobs: registerJobs([], []),
			newJobId: () => "00000000-0000-4000-b000-000000000001",
			jobsCommitted: () => {},
			restartRequested: () => {},
			random: () => 0.5,
			newApiToken: () => new Secret("wbt_unused-token"),
			newInvitationToken: () => new Secret("wbi_unused-token"),
			secretsKey: testSecretsKey(),
			sources: OFFLINE_SOURCES,
			execTimer: setSystemTimer,
			isInstanceAdmin: () => false,
			presenceIn: () => [],
			logger,
		}),
		operations,
		activePlugins: () => [],
		pluginClients: new Map(),
		realtime,
	};
	const server = startServer({
		port: 0,
		logger,
		checkDatabase: createPostgresCheck({
			url: new Secret(gate.url),
			timeoutMs: 5000,
			setTimer: setSystemTimer,
		}),
		newCorrelationId: () => `generated-${nextId++}`,
		startupStatus: () => startupStatus,
		api,
		client,
		pluginFiles,
		stopDeadline: { ms: STOP_DEADLINE_MS, setTimer: stopTimer },
	});
	running = server;
	return {
		gate,
		get: (path: string, headers: Record<string, string> = {}) =>
			fetch(`http://127.0.0.1:${server.port}${path}`, { headers }),
		head: (path: string) =>
			fetch(`http://127.0.0.1:${server.port}${path}`, { method: "HEAD" }),
		post: (path: string) =>
			fetch(`http://127.0.0.1:${server.port}${path}`, {
				method: "POST",
				body: "{}",
			}),
		stop: () => server.stop(),
		entries,
	};
}

const STOP_DEADLINE_MS = 180_000;

function manualTimer() {
	const pending: { expire: () => void; delayMs: number }[] = [];
	const setTimer: SetTimer = (expire, delayMs) => {
		const timer = { expire, delayMs };
		pending.push(timer);
		return () => pending.splice(pending.indexOf(timer), 1);
	};
	return { setTimer, pending };
}

async function untilTheCheckConnects(gate: PostgresGate): Promise<void> {
	while (gate.acceptedConnections === 0) await Bun.sleep(1);
}

describe("liveness", () => {
	test("answers alive while Postgres is unreachable", async () => {
		const { get } = await startTestServer();

		const response = await get("/health/live");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "alive" });
	});
});

describe("readiness", () => {
	test("reports not ready while Postgres is unreachable", async () => {
		const { get } = await startTestServer();

		const response = await get("/health/ready");

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ status: "not_ready" });
	});

	test("reports ready once Postgres becomes reachable", async () => {
		const { get, gate } = await startTestServer();
		const whileUnreachable = await get("/health/ready");
		gate.forward();

		const response = await get("/health/ready");

		expect(whileUnreachable.status).toBe(503);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "ready" });
	});

	test("reports not ready again when Postgres goes away", async () => {
		const { get, gate } = await startTestServer();
		gate.forward();
		const whileReachable = await get("/health/ready");
		gate.refuse();

		const response = await get("/health/ready");

		expect(whileReachable.status).toBe(200);
		expect(response.status).toBe(503);
	});

	test("stays ready when more probes arrive at once than Postgres has connections", async () => {
		const { get, gate } = await startTestServer();
		gate.forward();

		const responses = await Promise.all(
			Array.from({ length: PARALLEL_PROBES }, () => get("/health/ready")),
		);

		expect(
			responses.filter((response) => response.status !== 200),
		).toHaveLength(0);
	});

	test("reports not ready while the instance is still starting, even with Postgres reachable", async () => {
		const { get, gate, entries } = await startTestServer("starting");
		gate.forward();

		const response = await get("/health/ready");

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ status: "not_ready" });
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "debug",
				message: "not ready: instance starting",
			}),
		);
	});

	test("reports not ready and says so when the instance failed to start", async () => {
		const { get, gate, entries } = await startTestServer("failed");
		gate.forward();

		const response = await get("/health/ready");

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ status: "not_ready" });
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "not ready: instance failed to start",
			}),
		);
	});

	test("logs why it is not ready without leaking the database credentials", async () => {
		const { get, gate, entries } = await startTestServer();

		await get("/health/ready");

		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "not ready: database unreachable",
				reason: "ERR_POSTGRES_CONNECTION_REFUSED",
			}),
		);
		expect(JSON.stringify(entries)).not.toContain(new URL(gate.url).password);
	});
});

describe("correlation ID", () => {
	test("generates one per request, returns it and logs it", async () => {
		const { get, entries } = await startTestServer();

		const response = await get("/health/live");

		expect(response.headers.get("X-Correlation-ID")).toBe("generated-1");
		expect(entries).toEqual([
			expect.objectContaining({
				message: "request completed",
				correlationId: "generated-1",
			}),
		]);
	});

	test("adopts a valid incoming one", async () => {
		const { get, entries } = await startTestServer();

		const response = await get("/health/live", {
			"X-Correlation-ID": "client-42.a_b",
		});

		expect(response.headers.get("X-Correlation-ID")).toBe("client-42.a_b");
		expect(entries[0]).toMatchObject({ correlationId: "client-42.a_b" });
	});

	test.each([
		["with characters outside the allowed set", 'inject"ed {id}'],
		["that is too long", "a".repeat(129)],
	])("replaces an incoming one %s", async (_case, incoming) => {
		const { get, entries } = await startTestServer();

		const response = await get("/health/live", {
			"X-Correlation-ID": incoming,
		});

		expect(response.headers.get("X-Correlation-ID")).toBe("generated-1");
		expect(entries[0]).toMatchObject({ correlationId: "generated-1" });
	});
});

describe("stopping the server", () => {
	test("still answers a request that is in flight", async () => {
		const { get, gate, stop } = await startTestServer();
		gate.forward();
		gate.holdResponses();
		const answering = get("/health/ready");
		await untilTheCheckConnects(gate);

		const stopped = stop();
		gate.release();
		const response = await answering;
		await stopped;

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "ready" });
	});

	test("cuts off a request still in flight once the stop deadline passes", async () => {
		const timer = manualTimer();
		const { get, gate, stop, entries } = await startTestServer(
			"started",
			null,
			new Map(),
			timer.setTimer,
		);
		gate.forward();
		gate.holdResponses();
		const answering = get("/health/ready").then(
			() => "answered",
			() => "cut off",
		);
		await untilTheCheckConnects(gate);
		const stopped = stop();

		for (const { expire } of timer.pending) expire();
		await stopped;

		expect(await answering).toBe("cut off");
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "requests cut off when the server stopped",
				afterMs: STOP_DEADLINE_MS,
			}),
		);
	});

	test("does not wait for the stop deadline once no request is in flight", async () => {
		const timer = manualTimer();
		const { stop } = await startTestServer(
			"started",
			null,
			new Map(),
			timer.setTimer,
		);

		await stop();

		expect(timer.pending).toEqual([]);
	});
});

describe("unknown routes", () => {
	test("answer with a problem document and a logged correlation ID", async () => {
		const { get, entries } = await startTestServer();

		const response = await get("/nowhere?token=abc");

		expect(response.status).toBe(404);
		expect(response.headers.get("Content-Type")).toBe(
			"application/problem+json",
		);
		expect(await response.json()).toEqual({
			type: "urn:workbench:problem:route_not_found",
			title: "Not Found",
			status: 404,
			detail: "no route matches the method and path of the request",
			code: "route_not_found",
			correlationId: "generated-1",
			issues: [],
		});
		expect(entries).toEqual([
			expect.objectContaining({
				level: "info",
				correlationId: "generated-1",
				path: "/nowhere",
				status: 404,
			}),
		]);
	});
});

describe("the HTTP API", () => {
	test("answers 503 problem details while the instance is still starting", async () => {
		const { post } = await startTestServer("starting");

		const response = await post(
			"/api/workspaces/00000000-0000-4000-8000-00000000aaaa/operations/board.renameLabel",
		);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			type: "urn:workbench:problem:instance_not_ready",
			title: "Service Unavailable",
			status: 503,
			detail: "the instance is still starting",
			code: "instance_not_ready",
			correlationId: "generated-1",
			issues: [],
		});
	});

	test("answers 503 problem details at the MCP endpoint while the instance is still starting", async () => {
		const { post } = await startTestServer("starting");

		const response = await post("/api/mcp");

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({
			code: "instance_not_ready",
			detail: "the instance is still starting",
		});
	});

	test("answers 503 problem details when the instance failed to start", async () => {
		const { post } = await startTestServer("failed");

		const response = await post(
			"/api/workspaces/00000000-0000-4000-8000-00000000aaaa/operations/board.renameLabel",
		);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({
			type: "urn:workbench:problem:instance_not_ready",
			title: "Service Unavailable",
			status: 503,
			detail: "the instance failed to start",
			code: "instance_not_ready",
			correlationId: "generated-1",
			issues: [],
		});
	});
});

const SHELL_INDEX =
	'<!doctype html><html lang="en"><script type="module" src="/assets/shell-1a2b.js"></script></html>';

const SHELL_SCRIPT = 'document.title = "Workbench";';

const SHELL_MANIFEST = '{"name":"Workbench","start_url":"/"}';

const SHELL_SERVICE_WORKER = 'self.addEventListener("fetch", () => {});';

async function builtClient(): Promise<ClientAssets | null> {
	clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));
	await mkdir(join(clientDirectory, "assets"));
	await writeFile(join(clientDirectory, "index.html"), SHELL_INDEX);
	await writeFile(
		join(clientDirectory, "assets", "shell-1a2b.js"),
		SHELL_SCRIPT,
	);
	await writeFile(
		join(clientDirectory, "manifest.webmanifest"),
		SHELL_MANIFEST,
	);
	await writeFile(
		join(clientDirectory, "service-worker.js"),
		SHELL_SERVICE_WORKER,
	);
	await writeFile(join(clientDirectory, "secret.txt"), "not an asset");
	return loadClientAssets(clientDirectory);
}

const SECURITY_HEADERS = [
	"Content-Type",
	"Content-Security-Policy",
	"X-Content-Type-Options",
	"Referrer-Policy",
];

describe("the shell", () => {
	test("is served at the root with a content security policy and without caching", async () => {
		const { get } = await startTestServer("starting", await builtClient());

		const response = await get("/");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(SHELL_INDEX);
		expect(response.headers.get("Content-Type")).toBe(
			"text/html;charset=utf-8",
		);
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		expect(response.headers.get("Content-Security-Policy")).toBe(
			"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
	});

	test("allows the import map of the page as the only inline script", async () => {
		const importMap = '{"imports":{"react":"/assets/react-5f6a.js"}}';
		await builtClient();
		if (clientDirectory === undefined) throw new Error("no bundle");
		await writeFile(
			join(clientDirectory, "index.html"),
			`<!doctype html><html lang="en"><script type="importmap">${importMap}</script><script type="module" src="/assets/shell-1a2b.js"></script></html>`,
		);
		const { get } = await startTestServer(
			"started",
			await loadClientAssets(clientDirectory),
		);
		const digest = new Bun.CryptoHasher("sha256")
			.update(importMap)
			.digest("base64");

		const response = await get("/");

		expect(response.headers.get("Content-Security-Policy")).toBe(
			`default-src 'self'; script-src 'self' 'sha256-${digest}'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
		);
	});

	test("serves a page without scripts for a view popped out of the shell, with the security headers of the shell", async () => {
		const { get } = await startTestServer("started", await builtClient());
		const shell = await get("/");

		const response = await get("/popout");

		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain("<script");
		expect(SECURITY_HEADERS.map((name) => response.headers.get(name))).toEqual(
			SECURITY_HEADERS.map((name) => shell.headers.get(name)),
		);
	});

	test("serves the assets of the bundle for a year, since their names change with their content", async () => {
		const { get } = await startTestServer("started", await builtClient());

		const response = await get("/assets/shell-1a2b.js");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(SHELL_SCRIPT);
		expect(response.headers.get("Content-Type")).toStartWith("text/javascript");
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	test("serves the web app manifest without caching, so that a new release replaces it", async () => {
		const { get } = await startTestServer("started", await builtClient());

		const response = await get("/manifest.webmanifest");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(SHELL_MANIFEST);
		expect(response.headers.get("Content-Type")).toBe(
			"application/manifest+json",
		);
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	test("serves the service worker at the root, so that it controls the whole shell, without caching", async () => {
		const { get } = await startTestServer("started", await builtClient());

		const response = await get("/service-worker.js");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(SHELL_SERVICE_WORKER);
		expect(response.headers.get("Content-Type")).toStartWith("text/javascript");
		expect(response.headers.get("Cache-Control")).toBe("no-cache");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	test("answers HEAD for an asset with its headers and no body", async () => {
		const { head } = await startTestServer("started", await builtClient());

		const response = await head("/assets/shell-1a2b.js");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("");
		expect(response.headers.get("Content-Type")).toStartWith("text/javascript");
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=31536000, immutable",
		);
	});

	test.each([
		["/assets/../secret.txt"],
		["/assets/%2e%2e/secret.txt"],
		["/assets/..%2fsecret.txt"],
		["/assets/../index.html"],
		["/assets/"],
	])(
		"finds no asset for %s, whose name leads out of the assets of the bundle",
		async (path) => {
			const client = await builtClient();
			if (client === null) throw new Error("the bundle was not found");

			expect(clientResponse(client, path)).toBeUndefined();
		},
	);

	test.each([["/assets/shell-9z9z.js"], ["/secret.txt"], ["/index.html"]])(
		"answers 404 for %s, which is no asset of the bundle",
		async (path) => {
			const { get } = await startTestServer("started", await builtClient());

			const response = await get(path);

			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({ code: "route_not_found" });
		},
	);

	test("answers 404 at the root when the instance has no client bundle", async () => {
		const { get } = await startTestServer("started", null);

		const response = await get("/");

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ code: "route_not_found" });
	});

	test("is not found in a directory without a bundle", async () => {
		clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));

		expect(await loadClientAssets(clientDirectory)).toBeNull();
	});

	test("is not found in a directory with the page of the shell but without its assets", async () => {
		clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));
		await writeFile(join(clientDirectory, "index.html"), SHELL_INDEX);

		expect(await loadClientAssets(clientDirectory)).toBeNull();
	});

	test.each([["manifest.webmanifest"], ["service-worker.js"]])(
		"is not found in a directory whose bundle lacks %s",
		async (file) => {
			await builtClient();
			if (clientDirectory === undefined) throw new Error("no bundle");
			await rm(join(clientDirectory, file));

			expect(await loadClientAssets(clientDirectory)).toBeNull();
		},
	);
});

const NOTES_CHUNK = "export default { views: {} };";

async function notesFiles(): Promise<PluginFiles> {
	clientDirectory = await mkdtemp(join(tmpdir(), "workbench-plugin-files-"));
	const chunk = join(clientDirectory, "index-3c4d.js");
	await writeFile(chunk, NOTES_CHUNK);
	return new Map([["/plugins/1f2e/client/index-3c4d.js", Bun.file(chunk)]]);
}

describe("the client files of plugins", () => {
	test("are served for a year, since the digest of their artifact is part of their path", async () => {
		const { get } = await startTestServer("started", null, await notesFiles());

		const response = await get("/plugins/1f2e/client/index-3c4d.js");

		expect(response.status).toBe(200);
		expect(await response.text()).toBe(NOTES_CHUNK);
		expect(response.headers.get("Content-Type")).toStartWith("text/javascript");
		expect(response.headers.get("Cache-Control")).toBe(
			"public, max-age=31536000, immutable",
		);
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	test.each([
		["/plugins/1f2e/client/index-9z9z.js"],
		["/plugins/1f2e/client%2findex-3c4d.js"],
		["/assets/index-3c4d.js"],
	])("answer 404 for %s, which is no client file of a plugin", async (path) => {
		const { get } = await startTestServer("started", null, await notesFiles());

		const response = await get(path);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ code: "route_not_found" });
	});

	test.each([
		["is still starting", "starting", "the instance is still starting"],
		["failed to start", "failed", "the instance failed to start"],
	] as const)(
		"answer 503 problem details while the instance %s, so that the shell does not take a chunk for missing after a release",
		async (_, startupStatus, detail) => {
			const { get } = await startTestServer(startupStatus);

			const response = await get("/plugins/1f2e/client/index-3c4d.js");

			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({
				code: "instance_not_ready",
				detail,
			});
		},
	);

	test("answer HEAD with 503 while the instance is still starting", async () => {
		const { head } = await startTestServer("starting");

		const response = await head("/plugins/1f2e/client/index-3c4d.js");

		expect(response.status).toBe(503);
	});
});
