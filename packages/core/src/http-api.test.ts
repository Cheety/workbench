import { afterEach, describe, expect, test } from "bun:test";
import {
	DATABASE_CAPABILITY,
	defineOperation,
	definePlugin,
} from "@workbench/sdk";
import { z } from "zod";
import { apiTokenHash } from "./api-tokens.ts";
import type { PluginClient } from "./client/client-catalog.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import type { PluginPackage } from "./kernel.ts";
import { describeHttpApi } from "./openapi.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";

const IN_A_MONTH = new Date("2026-12-26T08:00:00.000Z");

const WORKSPACE = API_INSTANCE_WORKSPACE;

const entry = z.object({ id: z.string(), amount: z.number().int() });

const addEntry = defineOperation({
	name: "addEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ amount: z.number().int() }),
	output: entry,
	execute: async ({ amount }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${id}, ${ctx.workspace}, ${amount})`;
		if (amount < 0) throw new Error("negative amount at /srv/ledger/entries");
		return { id, amount };
	},
});

const listEntries = defineOperation({
	name: "listEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ entries: z.array(entry) }),
	execute: async (_input, ctx) => {
		const rows =
			await ctx.sql`SELECT id, amount FROM entries WHERE workspace_id = ${ctx.workspace} ORDER BY id`;
		return { entries: z.array(entry).parse(rows) };
	},
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({
			manifest: { name: "acme/ledger", capabilities: [DATABASE_CAPABILITY] },
		}),
		rights: [
			{ name: "acme/ledger.entry.add", defaultRoles: ["owner"] },
			{ name: "acme/ledger.entry.read", defaultRoles: ["owner"] },
		],
		operations: [addEntry, listEntries],
	}),
	loadMigrations: async () => [
		{
			name: "0001_create_entries.sql",
			sql: "CREATE TABLE entries (id uuid PRIMARY KEY, workspace_id uuid NOT NULL, amount integer NOT NULL);",
		},
	],
};

const listRosterUsers = defineOperation({
	name: "listUsers",
	kind: "query",
	target: "workspace",
	right: "acme/roster.user.read",
	input: z.object({}),
	output: z.object({}),
	execute: async () => ({}),
});

const listRosterUserSettings = defineOperation({
	...listRosterUsers,
	name: "listUserSettings",
});

const roster: PluginPackage = {
	packageName: "@workbench/plugin-roster",
	pluginId: "acme/roster",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({ manifest: { name: "acme/roster" } }),
		rights: [{ name: "acme/roster.user.read", defaultRoles: ["owner"] }],
		operations: [listRosterUsers, listRosterUserSettings],
	}),
};

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startLedgerInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([ledger]);
	instances.push(instance);
	return instance;
}

async function startRosterInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([roster]);
	instances.push(instance);
	return instance;
}

const ROSTER_NAMES_BY_CODE_POINT = [
	"acme/roster.listUserSettings",
	"acme/roster.listUsers",
];

async function rosterNames(response: Response): Promise<string[]> {
	return z
		.object({ operations: z.array(z.object({ name: z.string() })) })
		.parse(await response.json())
		.operations.map(({ name }) => name)
		.filter((name) => name.startsWith("acme/roster."));
}

function operationPath(operation: string): string {
	return `/api/workspaces/${WORKSPACE}/operations/${operation}`;
}

function bearer(token: string): Record<string, string> {
	return { Authorization: `Bearer ${token}` };
}

describe("an operation called over HTTP", () => {
	test("answers a mutation with its output when the token is valid", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: expect.any(String),
			amount: 42,
		});
	});

	test("reaches the operation of a plugin whose slash a proxy left encoded as %2F", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme%2Fledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		expect(response.status).toBe(200);
	});

	test.each(["bearer", "BEARER"])(
		"accepts the token in the scheme spelled %s",
		async (scheme) => {
			const api = await startLedgerInstance();
			const token = await api.issueToken("owner");

			const response = await api.post(
				operationPath("acme/ledger.addEntry"),
				JSON.stringify({ amount: 42 }),
				{ Authorization: `${scheme} ${token}` },
			);

			expect(response.status).toBe(200);
		},
	);

	test("answers a query with what a mutation wrote before", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const added = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);
		const { id } = z.object({ id: z.string() }).parse(await added.json());

		const response = await api.post(
			operationPath("acme/ledger.listEntries"),
			JSON.stringify({}),
			bearer(token),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			entries: [{ id, amount: 42 }],
		});
	});
});

describe("an operation on the instance called over HTTP", () => {
	test("lets an instance admin create a workspace without naming a workspace in the path", async () => {
		const api = await startLedgerInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await api.post(
			"/api/operations/core.createWorkspace",
			JSON.stringify({ name: "Finance" }),
			bearer(admin.token),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: expect.any(String),
			name: "Finance",
		});
	});

	test("answers 403 not_instance_admin to a token of an actor who is no instance admin", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			"/api/operations/core.createWorkspace",
			JSON.stringify({ name: "Finance" }),
			bearer(token),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "not_instance_admin",
		});
	});

	test("answers 400 workspace_required to an operation on a workspace called on the instance", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			"/api/operations/acme/ledger.listEntries",
			JSON.stringify({}),
			bearer(token),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "workspace_required",
		});
	});

	test("answers 400 workspace_not_expected to an operation on the instance called on a workspace", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("core.listWorkspaces"),
			JSON.stringify({ limit: 10, cursor: null }),
			bearer(token),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "workspace_not_expected",
		});
	});

	test("answers 405 to another method than POST", async () => {
		const api = await startLedgerInstance();

		const response = await api.send(
			"GET",
			"/api/operations/core.listWorkspaces",
		);

		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("POST");
	});
});

describe("a mutation called over HTTP with an Idempotency-Key", () => {
	test("is run once, and a repeated call receives the same body", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const headers = { ...bearer(token), "Idempotency-Key": "retry-1" };
		const first = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			headers,
		);

		const repeated = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			headers,
		);

		expect(repeated.status).toBe(200);
		expect(await repeated.text()).toBe(await first.text());
		expect(
			await api.database.sql`SELECT amount FROM plugin_acme__ledger.entries`,
		).toEqual([{ amount: 42 }]);
	});

	test("reads a key quoted as a structured field string as the key inside the quotes", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const first = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			{ ...bearer(token), "Idempotency-Key": 'retry "1"' },
		);

		const repeated = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			{ ...bearer(token), "Idempotency-Key": '"retry \\"1\\""' },
		);

		expect(await repeated.text()).toBe(await first.text());
		expect(
			await api.database.sql`SELECT amount FROM plugin_acme__ledger.entries`,
		).toEqual([{ amount: 42 }]);
	});

	test("answers 422 idempotency_key_reused when the key comes again with another body", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const headers = { ...bearer(token), "Idempotency-Key": "retry-1" };
		await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			headers,
		);

		const repeated = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 43 }),
			headers,
		);

		expect(repeated.status).toBe(422);
		expect(await repeated.json()).toEqual(
			expect.objectContaining({ code: "idempotency_key_reused" }),
		);
	});

	test.each([
		{ case: "the header twice", values: ["a", "b"] },
		{ case: "an unquoted key with a comma", values: ["a,b"] },
		{ case: "two structured field strings", values: ['"a", "b"'] },
		{ case: "a quoted key with a comma", values: ['"a, b"'] },
		{ case: "two halves of a quoted key", values: ['"a', 'b"'] },
	])(
		"answers 400 invalid_idempotency_key for $case, and runs nothing",
		async ({ values }) => {
			const api = await startLedgerInstance();
			const token = await api.issueToken("owner");
			const headers = new Headers(bearer(token));
			for (const value of values) headers.append("Idempotency-Key", value);

			const response = await api.post(
				operationPath("acme/ledger.addEntry"),
				JSON.stringify({ amount: 42 }),
				headers,
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual(
				expect.objectContaining({ code: "invalid_idempotency_key" }),
			);
			expect(
				await api.database.sql`SELECT amount FROM plugin_acme__ledger.entries`,
			).toEqual([]);
		},
	);

	test("answers 400 invalid_idempotency_key when the key is empty, and runs nothing", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			{ ...bearer(token), "Idempotency-Key": "" },
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual(
			expect.objectContaining({ code: "invalid_idempotency_key" }),
		);
		expect(
			await api.database.sql`SELECT amount FROM plugin_acme__ledger.entries`,
		).toEqual([]);
	});
});

describe("a query called over HTTP with an Idempotency-Key", () => {
	test("ignores the header sent twice", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const headers = new Headers(bearer(token));
		headers.append("Idempotency-Key", "a");
		headers.append("Idempotency-Key", "b");

		const response = await api.post(
			operationPath("acme/ledger.listEntries"),
			JSON.stringify({}),
			headers,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ entries: [] });
	});
});

describe("a call without a valid token", () => {
	test.each([
		{ case: "no token", reason: "missing_token", headers: async () => ({}) },
		{
			case: "a token in another scheme",
			reason: "missing_token",
			headers: async (api: ApiInstance) => ({
				Authorization: `Basic ${await api.issueToken("owner")}`,
			}),
		},
		{
			case: "an unknown token",
			reason: "unknown_token",
			headers: async () => bearer("wbt_never-issued"),
		},
		{
			case: "an expired token",
			reason: "expired_token",
			headers: async (api: ApiInstance) => {
				const token = await api.issueToken("owner");
				api.setClock(IN_A_MONTH);
				return bearer(token);
			},
		},
	])(
		"is rejected with 401 problem details when it carries $case",
		async ({ reason, headers }) => {
			const api = await startLedgerInstance();

			const response = await api.post(
				operationPath("acme/ledger.addEntry"),
				JSON.stringify({ amount: 42 }),
				await headers(api),
			);

			expect(response.status).toBe(401);
			expect(response.headers.get("Content-Type")).toBe(
				"application/problem+json",
			);
			expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
			expect(await response.json()).toEqual({
				type: "urn:workbench:problem:unauthenticated",
				title: "Unauthorized",
				status: 401,
				detail: "the request needs a valid API token as a bearer token",
				code: "unauthenticated",
				correlationId: "request-1",
				issues: [],
			});
			expect(api.logEntries).toContainEqual(
				expect.objectContaining({
					level: "warn",
					message: "request not authenticated",
					correlationId: "request-1",
					reason,
				}),
			);
		},
	);

	test("leaves the operation unexecuted", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer("wbt_never-issued"),
		);
		const listed = await api.post(
			operationPath("acme/ledger.listEntries"),
			JSON.stringify({}),
			bearer(token),
		);

		expect(await listed.json()).toEqual({ entries: [] });
	});
});

describe("the audit read over HTTP", () => {
	test("names the service account and the API token of a mutation by their ids, never the token or its hash", async () => {
		const api = await startLedgerInstance();
		const { token, serviceAccountId, apiTokenId } =
			await api.issueIdentifiedToken("owner");
		await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		const response = await api.post(
			operationPath("core.listAuditEntries"),
			JSON.stringify({ limit: 10, cursor: null }),
			bearer(token),
		);

		const body = await response.text();
		const [stored] = z
			.array(z.object({ entries: z.string() }))
			.parse(
				await api.database
					.sql`SELECT coalesce(json_agg(audit_entries), '[]')::text AS entries FROM core.audit_entries`,
			);
		expect(response.status).toBe(200);
		expect(JSON.parse(body)).toEqual({
			entries: [
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: { kind: "service_account", id: serviceAccountId },
					apiTokenId,
					operation: "acme/ledger.addEntry",
					workspace: WORKSPACE,
					result: "succeeded",
					member: null,
					role: null,
				},
			],
			nextCursor: null,
		});
		expect(body).not.toContain(token);
		expect(body).not.toContain(apiTokenHash(token));
		expect(stored?.entries).not.toContain(token);
		expect(stored?.entries).not.toContain(apiTokenHash(token));
	});
});

describe("a call with another method than POST", () => {
	test.each(["GET", "PUT", "DELETE"])(
		"is answered with 405 problem details allowing POST for %s, before authentication",
		async (method) => {
			const api = await startLedgerInstance();

			const response = await api.send(
				method,
				operationPath("acme/ledger.addEntry"),
			);

			expect(response.status).toBe(405);
			expect(response.headers.get("Allow")).toBe("POST");
			expect(response.headers.get("Content-Type")).toBe(
				"application/problem+json",
			);
			expect(await response.json()).toEqual({
				type: "urn:workbench:problem:method_not_allowed",
				title: "Method Not Allowed",
				status: 405,
				detail: expect.any(String),
				code: "method_not_allowed",
				correlationId: "request-1",
				issues: [],
			});
		},
	);
});

describe("a failing call over HTTP", () => {
	test("answers with the problem details of the failure", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: "a lot" }),
			bearer(token),
		);

		expect(response.status).toBe(400);
		expect(response.headers.get("Content-Type")).toBe(
			"application/problem+json",
		);
		expect(await response.json()).toMatchObject({
			type: "urn:workbench:problem:invalid_input",
			status: 400,
			code: "invalid_input",
			correlationId: "request-1",
			issues: [{ path: ["amount"] }],
		});
	});

	test("answers 403 problem details to a token whose role lacks the right of the operation", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("viewer");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			type: "urn:workbench:problem:missing_right",
			title: "Forbidden",
			status: 403,
			code: "missing_right",
		});
	});

	test("answers 400 problem details when the body is not JSON", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			"{amount: 42",
			bearer(token),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_input",
			issues: [],
		});
	});

	test("answers 400 problem details and runs nothing when the body is not UTF-8", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const latin1Body = Buffer.concat([
			Buffer.from('{"amount":42,"memo":"M'),
			Buffer.from([0xfc]),
			Buffer.from('ller"}'),
		]);

		const response = await fetch(
			`${api.url}${operationPath("acme/ledger.addEntry")}`,
			{ method: "POST", body: latin1Body, headers: bearer(token) },
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_input",
			issues: [],
		});
		expect(
			await api.database.sql`SELECT id FROM plugin_acme__ledger.entries`,
		).toEqual([]);
		expect(await api.database.sql`SELECT id FROM core.audit_entries`).toEqual(
			[],
		);
	});

	test("answers 413 problem details when the body exceeds 1 MiB", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42, padding: "x".repeat(1024 * 1024) }),
			bearer(token),
		);

		expect(response.status).toBe(413);
		expect(await response.json()).toMatchObject({
			code: "body_too_large",
		});
	});

	test("accepts a body of exactly 1 MiB", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const body = JSON.stringify({ amount: 42, padding: "" });

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			body.padEnd(1024 * 1024, " "),
			bearer(token),
		);

		expect(response.status).toBe(200);
	});

	test.each([
		{
			case: "operation",
			path: `/api/workspaces/${WORKSPACE}/operations/acme/ledger.%E0`,
		},
		{
			case: "workspace",
			path: "/api/workspaces/%E0/operations/acme/ledger.addEntry",
		},
	])(
		"answers 400 problem details when the $case in the path is not valid percent-encoding",
		async ({ path }) => {
			const api = await startLedgerInstance();
			const token = await api.issueToken("owner");

			const response = await api.post(
				path,
				JSON.stringify({ amount: 42 }),
				bearer(token),
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				code: "malformed_path",
			});
		},
	);

	test("answers 400 problem details when the workspace in the path is not a UUID", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			"/api/workspaces/accounts/operations/acme/ledger.addEntry",
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_workspace_id",
		});
	});

	test("answers 404 problem details for an operation no plugin registered", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.closeBook"),
			JSON.stringify({}),
			bearer(token),
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ code: "unknown_operation" });
	});

	test("answers an internal error neutrally and keeps the details in the log", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: -1 }),
			bearer(token),
		);

		expect(response.status).toBe(500);
		const body = await response.text();
		expect(JSON.parse(body)).toEqual({
			type: "urn:workbench:problem:internal_error",
			title: "Internal Server Error",
			status: 500,
			detail: "the operation failed for an internal reason",
			code: "internal_error",
			correlationId: "request-1",
			issues: [],
		});
		expect(body).not.toContain("/srv/ledger");
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				correlationId: "request-1",
				error: expect.objectContaining({
					message: "negative amount at /srv/ledger/entries",
				}),
			}),
		);
	});

	test("answers an internal error neutrally when the database is unreachable during authentication", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		api.refuseAuthenticationDatabase();

		const response = await api.post(
			operationPath("acme/ledger.addEntry"),
			JSON.stringify({ amount: 42 }),
			bearer(token),
		);

		expect(response.status).toBe(500);
		const body = await response.text();
		expect(JSON.parse(body)).toEqual({
			type: "urn:workbench:problem:internal_error",
			title: "Internal Server Error",
			status: 500,
			detail: "the request failed for an internal reason",
			code: "internal_error",
			correlationId: "request-1",
			issues: [],
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "request failed",
				correlationId: "request-1",
			}),
		);
	});
});

const documentedOperationList = z.object({
	paths: z.object({
		"/api/operations": z.object({
			get: z.object({
				responses: z.object({
					"200": z.object({
						content: z.object({
							"application/json": z.object({
								schema: z.record(z.string(), z.unknown()),
							}),
						}),
					}),
				}),
			}),
		}),
	}),
});

describe("the operations listed over HTTP", () => {
	test("name every operation of the core and the active plugins with its kind, sorted by name", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await fetch(`${api.url}/api/operations`, {
			headers: bearer(token),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			operations: [
				{ name: "acme/ledger.addEntry", kind: "mutation" },
				{ name: "acme/ledger.listEntries", kind: "query" },
				{ name: "core.activatePlugin", kind: "mutation" },
				{ name: "core.addPrivateSource", kind: "mutation" },
				{ name: "core.addSource", kind: "mutation" },
				{ name: "core.adoptWorkspaceLayout", kind: "mutation" },
				{ name: "core.approveOverride", kind: "mutation" },
				{ name: "core.changeSourceToken", kind: "mutation" },
				{ name: "core.changeSourceUrl", kind: "mutation" },
				{ name: "core.checkForUpdates", kind: "mutation" },
				{ name: "core.clearInstanceSetting", kind: "mutation" },
				{ name: "core.clearShortcut", kind: "mutation" },
				{ name: "core.clearUserSetting", kind: "mutation" },
				{ name: "core.clearWorkspaceSetting", kind: "mutation" },
				{ name: "core.createApiToken", kind: "mutation" },
				{ name: "core.createInvitation", kind: "mutation" },
				{ name: "core.createServiceAccount", kind: "mutation" },
				{ name: "core.createServiceAccountApiToken", kind: "mutation" },
				{ name: "core.createWorkspace", kind: "mutation" },
				{ name: "core.deactivatePlugin", kind: "mutation" },
				{ name: "core.deactivateServiceAccount", kind: "mutation" },
				{ name: "core.deactivateUser", kind: "mutation" },
				{ name: "core.defineRole", kind: "mutation" },
				{ name: "core.deleteUser", kind: "mutation" },
				{ name: "core.deleteWorkspace", kind: "mutation" },
				{ name: "core.downgradePlugin", kind: "mutation" },
				{ name: "core.findLayout", kind: "query" },
				{ name: "core.getRestartStatus", kind: "query" },
				{ name: "core.getWorkspaceLayout", kind: "query" },
				{ name: "core.grantMembership", kind: "mutation" },
				{ name: "core.installPlugin", kind: "mutation" },
				{ name: "core.linkObjects", kind: "mutation" },
				{ name: "core.listApiTokens", kind: "query" },
				{ name: "core.listAuditEntries", kind: "query" },
				{ name: "core.listBacklinks", kind: "query" },
				{ name: "core.listInstalledPlugins", kind: "query" },
				{ name: "core.listInstanceAuditEntries", kind: "query" },
				{ name: "core.listInstanceSettings", kind: "query" },
				{ name: "core.listInvitations", kind: "query" },
				{ name: "core.listLinks", kind: "query" },
				{ name: "core.listOverrides", kind: "query" },
				{ name: "core.listPersonalSecrets", kind: "query" },
				{ name: "core.listPersonalSettings", kind: "query" },
				{ name: "core.listPluginRegistrations", kind: "query" },
				{ name: "core.listServiceAccountApiTokens", kind: "query" },
				{ name: "core.listServiceAccounts", kind: "query" },
				{ name: "core.listSettings", kind: "query" },
				{ name: "core.listShortcuts", kind: "query" },
				{ name: "core.listSources", kind: "query" },
				{ name: "core.listUsers", kind: "query" },
				{ name: "core.listWorkspaceLayouts", kind: "query" },
				{ name: "core.listWorkspaces", kind: "query" },
				{ name: "core.lockSetting", kind: "mutation" },
				{ name: "core.previewPluginUninstallation", kind: "query" },
				{ name: "core.publishLayout", kind: "mutation" },
				{ name: "core.removePersonalSecret", kind: "mutation" },
				{ name: "core.removeSource", kind: "mutation" },
				{ name: "core.renameServiceAccount", kind: "mutation" },
				{ name: "core.restartInstance", kind: "mutation" },
				{ name: "core.restoreWorkspace", kind: "mutation" },
				{ name: "core.revokeApiToken", kind: "mutation" },
				{ name: "core.revokeInvitation", kind: "mutation" },
				{ name: "core.revokeMembership", kind: "mutation" },
				{ name: "core.revokeOverride", kind: "mutation" },
				{ name: "core.revokeServiceAccountApiToken", kind: "mutation" },
				{ name: "core.saveLayout", kind: "mutation" },
				{ name: "core.searchObjects", kind: "query" },
				{ name: "core.setInstanceSetting", kind: "mutation" },
				{ name: "core.setPersonalSecret", kind: "mutation" },
				{ name: "core.setShortcut", kind: "mutation" },
				{ name: "core.setUserSetting", kind: "mutation" },
				{ name: "core.setWorkspaceSetting", kind: "mutation" },
				{ name: "core.uninstallPlugin", kind: "mutation" },
				{ name: "core.unlockSetting", kind: "mutation" },
				{ name: "core.updatePlugin", kind: "mutation" },
			],
		});
	});

	test("sort the names by their code points, so an upper-case letter comes before a lower-case one", async () => {
		const api = await startRosterInstance();
		const token = await api.issueToken("owner");

		const response = await fetch(`${api.url}/api/operations`, {
			headers: bearer(token),
		});

		expect(await rosterNames(response)).toEqual(ROSTER_NAMES_BY_CODE_POINT);
	});

	test("match the schema of the list in the OpenAPI document", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const document = documentedOperationList.parse(
			await describeHttpApi([ledger], setSystemTimer),
		);
		const documentedList = z.fromJSONSchema(
			document.paths["/api/operations"].get.responses["200"].content[
				"application/json"
			].schema,
		);

		const response = await fetch(`${api.url}/api/operations`, {
			headers: bearer(token),
		});

		const listed = z
			.object({ operations: z.array(z.looseObject({})) })
			.parse(await response.json());
		expect(documentedList.safeParse(listed).error?.issues).toBeUndefined();
		expect(
			documentedList.safeParse({
				operations: listed.operations.map((operation) => ({
					...operation,
					kind: "command",
				})),
			}).success,
		).toBe(false);
	});

	test("are not listed without a valid token", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("GET", "/api/operations");

		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
		expect(await response.json()).toMatchObject({ code: "unauthenticated" });
	});

	test.each(["POST", "DELETE"])(
		"are answered with 405 problem details allowing GET for %s, before authentication",
		async (method) => {
			const api = await startLedgerInstance();

			const response = await api.send(method, "/api/operations");

			expect(response.status).toBe(405);
			expect(response.headers.get("Allow")).toBe("GET");
			expect(await response.json()).toEqual({
				type: "urn:workbench:problem:method_not_allowed",
				title: "Method Not Allowed",
				status: 405,
				detail: expect.any(String),
				code: "method_not_allowed",
				correlationId: "request-1",
				issues: [],
			});
		},
	);
});

const EXECUTABLE_OPERATIONS_PATH = `/api/workspaces/${WORKSPACE}/operations`;

const executableOperations = z.object({
	operations: z.array(z.object({ name: z.string(), kind: z.string() })),
});

async function listExecutableOperations(
	api: ApiInstance,
	token: string,
	path = EXECUTABLE_OPERATIONS_PATH,
): Promise<Response> {
	return fetch(`${api.url}${path}`, { headers: bearer(token) });
}

async function executableNames(response: Response): Promise<string[]> {
	return executableOperations
		.parse(await response.json())
		.operations.map(({ name }) => name);
}

describe("the operations a caller may execute in a workspace, listed over HTTP", () => {
	test("name the operations of the plugins whose right the role of the caller grants, with their kind", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await listExecutableOperations(api, token);

		expect(response.status).toBe(200);
		expect(
			executableOperations
				.parse(await response.json())
				.operations.filter(({ name }) => name.startsWith("acme/ledger.")),
		).toEqual([
			{ name: "acme/ledger.addEntry", kind: "mutation" },
			{ name: "acme/ledger.listEntries", kind: "query" },
		]);
	});

	test("sort the names by their code points, so an upper-case letter comes before a lower-case one", async () => {
		const api = await startRosterInstance();
		const token = await api.issueToken("owner");

		const response = await listExecutableOperations(api, token);

		expect(await rosterNames(response)).toEqual(ROSTER_NAMES_BY_CODE_POINT);
	});

	test("leave out every operation whose right the role of the caller lacks", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("viewer");

		const names = await executableNames(
			await listExecutableOperations(api, token),
		);

		expect(names.filter((name) => name.startsWith("acme/ledger."))).toEqual([]);
		expect(names).toContain("core.findLayout");
		expect(names).not.toContain("core.publishLayout");
	});

	test("leave out the operations on the instance", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const names = await executableNames(
			await listExecutableOperations(api, token),
		);

		expect(names).not.toContain("core.listWorkspaces");
	});

	test("leave out the operations of a custom role that does not grant their right", async () => {
		const api = await startLedgerInstance();
		await api.database
			.sql`INSERT INTO core.roles (name, created_at) VALUES ('reader', now())`;
		await api.database
			.sql`INSERT INTO core.role_rights (role_name, right_name) VALUES ('reader', 'acme/ledger.entry.read')`;
		const token = await api.issueToken("reader");

		const names = await executableNames(
			await listExecutableOperations(api, token),
		);

		expect(names.filter((name) => name.startsWith("acme/ledger."))).toEqual([
			"acme/ledger.listEntries",
		]);
	});

	test("name for an instance admin without membership only the operations the instance admin may call on any workspace", async () => {
		const api = await startLedgerInstance();
		const { token } = await api.issueInstanceAdminToken();

		const names = await executableNames(
			await listExecutableOperations(api, token),
		);

		expect(names).toEqual(["core.grantMembership", "core.revokeMembership"]);
	});

	test("leave out the operations outside the scope of the calling token", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const scoped = z.object({ token: z.string() }).parse(
			await (
				await api.post(
					"/api/operations/core.createApiToken",
					JSON.stringify({
						validDays: 1,
						operations: ["acme/ledger.listEntries"],
						workspaces: null,
					}),
					bearer(token),
				)
			).json(),
		);

		const names = await executableNames(
			await listExecutableOperations(api, scoped.token),
		);

		expect(names).toEqual(["acme/ledger.listEntries"]);
	});

	test("answer 404 workspace_not_found to a caller without membership, as for a workspace that does not exist", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		await api.database.sql`DELETE FROM core.memberships`;

		const answers = [
			await listExecutableOperations(api, token),
			await listExecutableOperations(
				api,
				token,
				"/api/workspaces/00000000-0000-4000-8000-0000000000ff/operations",
			),
		];

		expect(
			await Promise.all(
				answers.map(async (answer) => ({
					status: answer.status,
					code: z.object({ code: z.string() }).parse(await answer.json()).code,
				})),
			),
		).toEqual([
			{ status: 404, code: "workspace_not_found" },
			{ status: 404, code: "workspace_not_found" },
		]);
	});

	test("answer 400 invalid_workspace_id when the workspace in the path is not a UUID", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");

		const response = await listExecutableOperations(
			api,
			token,
			"/api/workspaces/accounts/operations",
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			code: "invalid_workspace_id",
		});
	});

	test("are listed for the session of a user and write no audit entry", async () => {
		const api = await startLedgerInstance();
		const user = await api.createUser("alice", "correct horse battery staple");
		await api.database
			.sql`INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at) VALUES (${WORKSPACE}, 'user', ${user}, 'viewer', now())`;
		const login = await api.post(
			"/api/session",
			JSON.stringify({
				name: "alice",
				password: "correct horse battery staple",
			}),
			{ "Content-Type": "application/json" },
		);
		const cookie = login.headers.get("Set-Cookie")?.split(";")[0] ?? "";

		const response = await fetch(`${api.url}${EXECUTABLE_OPERATIONS_PATH}`, {
			headers: { Cookie: cookie },
		});

		expect(response.status).toBe(200);
		expect(
			await api.database
				.sql`SELECT operation FROM core.audit_entries WHERE result = 'denied'`,
		).toEqual([]);
	});

	test("are not listed without a valid token or session", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("GET", EXECUTABLE_OPERATIONS_PATH);

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ code: "unauthenticated" });
	});

	test("are answered with 405 allowing GET for POST, before authentication", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("POST", EXECUTABLE_OPERATIONS_PATH);

		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET");
		expect(await response.json()).toMatchObject({
			code: "method_not_allowed",
		});
	});

	test("match the schema of the list in the OpenAPI document", async () => {
		const api = await startLedgerInstance();
		const token = await api.issueToken("owner");
		const document = z
			.object({
				paths: z.object({
					"/api/workspaces/{workspace}/operations": z.object({
						get: z.object({
							responses: z.object({
								"200": z.object({
									content: z.object({
										"application/json": z.object({
											schema: z.record(z.string(), z.json()),
										}),
									}),
								}),
							}),
						}),
					}),
				}),
			})
			.parse(await describeHttpApi([ledger], setSystemTimer));
		const documentedList = z.fromJSONSchema(
			document.paths["/api/workspaces/{workspace}/operations"].get.responses[
				"200"
			].content["application/json"].schema,
		);

		const response = await listExecutableOperations(api, token);

		expect(
			documentedList.safeParse(await response.json()).error?.issues,
		).toBeUndefined();
	});
});

describe("the rights of a custom role", () => {
	test("rejects a right named in the old plugin-ID format", async () => {
		const api = await startLedgerInstance();
		await api.database
			.sql`INSERT INTO core.roles (name, created_at) VALUES ('reader', now())`;

		const stored = api.database
			.sql`INSERT INTO core.role_rights (role_name, right_name) VALUES ('reader', 'reference.note.read')`;

		await expect(stored).rejects.toThrow("role_rights_right_name_check");
	});
});

const tally: PluginPackage = {
	packageName: "@workbench/plugin-tally",
	pluginId: "acme/tally",
	version: "2.0.0",
	loadDefinition: async () =>
		definePlugin({ manifest: { name: "acme/tally" } }),
};

describe("the active plugins listed over HTTP", () => {
	test("name each active plugin, for the shell to load their client parts", async () => {
		const api = await startApiInstance([ledger, tally]);
		instances.push(api);
		const token = await api.issueToken("viewer");

		const response = await fetch(`${api.url}/api/plugins`, {
			headers: bearer(token),
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			plugins: [{ name: "acme/ledger" }, { name: "acme/tally" }],
		});
	});

	test("carry the catalog, chunk and stylesheet of the client part only for active plugins with one", async () => {
		const ledgerClient: PluginClient = {
			catalog: {
				messages: { en: { ledger: "Ledger" }, de: { ledger: "Hauptbuch" } },
				views: [{ id: "ledger", title: "ledger", regions: ["main"] }],
				commands: [],
				contributions: [],
				settings: [],
				layout: false,
			},
			chunk: "/plugins/5e6f/client/index-5e6f.js",
			stylesheet: "/plugins/5e6f/client/index-5e6f.css",
		};
		const api = await startApiInstance([ledger, tally], {
			oidcFetch: null,
			pluginClients: new Map([
				["acme/ledger", ledgerClient],
				[
					"acme/absent",
					{ ...ledgerClient, chunk: "/plugins/7a8b/client/index-7a8b.js" },
				],
			]),
		});
		instances.push(api);
		const token = await api.issueToken("viewer");

		const response = await fetch(`${api.url}/api/plugins`, {
			headers: bearer(token),
		});

		expect(await response.json()).toEqual({
			plugins: [
				{ name: "acme/ledger", client: ledgerClient },
				{ name: "acme/tally" },
			],
		});
	});

	test("are listed for the session of a user", async () => {
		const api = await startLedgerInstance();
		await api.createUser("alice", "correct horse battery staple");
		const login = await api.post(
			"/api/session",
			JSON.stringify({
				name: "alice",
				password: "correct horse battery staple",
			}),
			{ "Content-Type": "application/json" },
		);
		const cookie = login.headers.get("Set-Cookie")?.split(";")[0] ?? "";

		const response = await fetch(`${api.url}/api/plugins`, {
			headers: { Cookie: cookie },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			plugins: [{ name: "acme/ledger" }],
		});
	});

	test("are not listed without a valid token or session", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("GET", "/api/plugins");

		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ code: "unauthenticated" });
	});

	test("are answered with 405 allowing GET for POST, before authentication", async () => {
		const api = await startLedgerInstance();

		const response = await api.send("POST", "/api/plugins");

		expect(response.status).toBe(405);
		expect(response.headers.get("Allow")).toBe("GET");
		expect(await response.json()).toMatchObject({
			code: "method_not_allowed",
		});
	});
});
