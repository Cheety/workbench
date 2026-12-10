import { afterEach, describe, expect, test } from "bun:test";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";

const instances: ApiInstance[] = [];

afterEach(async () => {
	const started = instances.splice(0);
	for (const instance of started) await instance.stop();
	expect(
		started.flatMap((instance) =>
			instance.logEntries.filter(
				({ message }) => message === "operation answered an undeclared error",
			),
		),
	).toEqual([]);
});

async function startInstance(): Promise<ApiInstance> {
	const instance = await startApiInstance([]);
	instances.push(instance);
	return instance;
}

function callOnInstance(
	api: ApiInstance,
	token: string,
	operation: string,
	input: unknown,
): Promise<Response> {
	return api.post(`/api/operations/${operation}`, JSON.stringify(input), {
		Authorization: `Bearer ${token}`,
	});
}

async function instanceAudit(
	api: ApiInstance,
	adminToken: string,
): Promise<unknown> {
	const response = await callOnInstance(
		api,
		adminToken,
		"core.listInstanceAuditEntries",
		{ limit: 10, cursor: null },
	);
	return response.json();
}

const createdServiceAccount = z.object({ id: z.string() });

describe("creating a service account", () => {
	test("answers with the new service account and audits it as the subject", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccount",
			{ name: "  triage agent " },
		);

		expect(response.status).toBe(200);
		const created = await response.json();
		expect(created).toEqual({
			id: expect.any(String),
			name: "triage agent",
			plugin: null,
			createdAt: "2026-11-26T08:00:00.000Z",
			deactivatedAt: null,
		});
		const { id } = createdServiceAccount.parse(created);
		expect(id).not.toBe(admin.serviceAccountId);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.createServiceAccount",
					workspace: null,
					result: "succeeded",
					member: { kind: "service_account", id },
				},
			],
		});
	});

	test.each([
		{ case: "an empty name", name: "   " },
		{ case: "a name longer than 200 characters", name: "a".repeat(201) },
	])("rejects $case", async ({ name }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccount",
			{ name },
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "invalid_input" });
	});
});

describe("creating a service account again with the same Idempotency-Key", () => {
	test("answers with the first service account and creates no second one", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const create = async () => {
			const response = await api.post(
				"/api/operations/core.createServiceAccount",
				JSON.stringify({ name: "triage agent" }),
				{
					Authorization: `Bearer ${admin.token}`,
					"Idempotency-Key": "create-triage-agent",
				},
			);
			return response.json();
		};
		const first = await create();

		const repeated = await create();

		expect(repeated).toEqual(first);
		expect(
			await api.database
				.sql`SELECT name FROM core.service_accounts WHERE id <> ${admin.serviceAccountId}`,
		).toEqual([{ name: "triage agent" }]);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [{ operation: "core.createServiceAccount" }],
			nextCursor: null,
		});
	});
});

async function createServiceAccount(
	api: ApiInstance,
	adminToken: string,
	name: string,
): Promise<string> {
	const response = await callOnInstance(
		api,
		adminToken,
		"core.createServiceAccount",
		{ name },
	);
	return createdServiceAccount.parse(await response.json()).id;
}

function createApiTokenOf(
	api: ApiInstance,
	adminToken: string,
	serviceAccount: string,
): Promise<Response> {
	return callOnInstance(api, adminToken, "core.createServiceAccountApiToken", {
		serviceAccount,
		validDays: 7,
		operations: null,
		workspaces: null,
	});
}

const createdApiToken = z.object({ id: z.string(), token: z.string() });

const listedApiTokens = z.object({
	apiTokens: z.array(z.unknown()),
	nextCursor: z.string().nullable(),
});

describe("creating an API token of a service account", () => {
	test("lets the service account act with the membership the instance admin granted it", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		await api.post(
			`/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/core.grantMembership`,
			JSON.stringify({
				actor: { kind: "service_account", id: agent },
				role: "editor",
			}),
			{ Authorization: `Bearer ${admin.token}` },
		);

		const response = await createApiTokenOf(api, admin.token, agent);

		expect(response.status).toBe(200);
		const created = await response.json();
		expect(created).toEqual({
			id: expect.any(String),
			serviceAccount: agent,
			token: "wbt_created-token-1",
			expiresAt: "2026-12-03T08:00:00.000Z",
			operations: null,
			workspaces: null,
		});
		const listed = await callOnInstance(
			api,
			createdApiToken.parse(created).token,
			"core.listWorkspaces",
			{ limit: 10, cursor: null },
		);
		expect(await listed.json()).toEqual({
			workspaces: [
				{ id: API_INSTANCE_WORKSPACE, name: "Accounts", role: "editor" },
			],
			nextCursor: null,
		});
	});

	test("audits the service account and its new token as the subject", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await createApiTokenOf(api, admin.token, agent);

		const { id } = createdApiToken.parse(await response.json());
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					apiTokenId: admin.apiTokenId,
					operation: "core.createServiceAccountApiToken",
					workspace: null,
					result: "succeeded",
					member: { kind: "service_account", id: agent },
					subjectApiTokenId: id,
					subjectApiTokenLimits: {
						expiresAt: "2026-12-03T08:00:00.000Z",
						operations: null,
						workspaces: null,
					},
				},
				{ operation: "core.createServiceAccount" },
			],
		});
	});

	test("keeps the token in no column", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await createApiTokenOf(api, admin.token, agent);

		const { token } = createdApiToken.parse(await response.json());
		const rows: { stored: string }[] = await api.database
			.sql`SELECT to_jsonb(api_tokens)::text AS stored FROM core.api_tokens WHERE service_account_id = ${agent}`;
		expect(rows.map(({ stored }) => stored.includes(token))).toEqual([false]);
	});

	test("creates a new token for every call, also under the same Idempotency-Key", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const create = async () => {
			const response = await api.post(
				"/api/operations/core.createServiceAccountApiToken",
				JSON.stringify({
					serviceAccount: agent,
					validDays: 7,
					operations: null,
					workspaces: null,
				}),
				{
					Authorization: `Bearer ${admin.token}`,
					"Idempotency-Key": "same-key",
				},
			);
			return createdApiToken.parse(await response.json()).token;
		};

		const tokens = [await create(), await create()];

		expect(tokens).toEqual(["wbt_created-token-1", "wbt_created-token-2"]);
	});

	test("leaves the token valid once the token of the instance admin it was created with is revoked", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const created = await createApiTokenOf(api, admin.token, agent);
		const { token } = createdApiToken.parse(await created.json());
		await callOnInstance(api, admin.token, "core.revokeApiToken", {
			id: admin.apiTokenId,
		});

		const response = await callOnInstance(api, token, "core.listWorkspaces", {
			limit: 10,
			cursor: null,
		});

		expect(response.status).toBe(200);
		const revoked = await callOnInstance(
			api,
			admin.token,
			"core.listWorkspaces",
			{ limit: 10, cursor: null },
		);
		expect(revoked.status).toBe(401);
	});

	test("limits the token to the scope the instance admin names", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: agent,
				validDays: 7,
				operations: ["core.listApiTokens"],
				workspaces: null,
			},
		);

		const { token } = createdApiToken.parse(await response.json());
		const outside = await callOnInstance(api, token, "core.listWorkspaces", {
			limit: 10,
			cursor: null,
		});
		expect(outside.status).toBe(403);
		expect(await outside.json()).toMatchObject({
			code: "operation_outside_token_scope",
		});
	});

	test.each([
		{
			case: "a service account that does not exist",
			serviceAccount: () => "00000000-0000-4000-8000-00000000ffff",
			operations: null,
			status: 404,
			code: "core.service_account_not_found",
		},
		{
			case: "the service account of the call, which creates its own tokens with core.createApiToken",
			serviceAccount: (admin: string) => admin,
			operations: null,
			status: 422,
			code: "core.instance_admin_service_account",
		},
		{
			case: "a scope with an operation that does not exist",
			serviceAccount: (_admin: string, agent: string) => agent,
			operations: ["core.launchRocket"],
			status: 422,
			code: "core.unknown_scope_operation",
		},
	])("rejects $case", async ({ serviceAccount, operations, status, code }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: serviceAccount(admin.serviceAccountId, agent),
				validDays: 7,
				operations,
				workspaces: null,
			},
		);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ code });
		expect(
			await api.database
				.sql`SELECT count(*)::int AS count FROM core.api_tokens WHERE id <> ${admin.apiTokenId}`,
		).toEqual([{ count: 0 }]);
	});

	test("rejects another service account that is an instance admin, so that no instance admin widens its token through a second one", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const secondAdmin = await api.issueInstanceAdminToken();

		const response = await createApiTokenOf(
			api,
			admin.token,
			secondAdmin.serviceAccountId,
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.instance_admin_service_account",
		});
		expect(
			await api.database
				.sql`SELECT id FROM core.api_tokens WHERE service_account_id = ${secondAdmin.serviceAccountId}`,
		).toEqual([{ id: secondAdmin.apiTokenId }]);
	});
});

describe("creating an API token of a service account that is an instance admin", () => {
	test("leaves a denied audit entry of the instance admin who tried, naming the instance admin it was for", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const secondAdmin = await api.issueInstanceAdminToken();

		const response = await createApiTokenOf(
			api,
			admin.token,
			secondAdmin.serviceAccountId,
		);

		expect(response.status).toBe(422);
		expect(await instanceAudit(api, admin.token)).toEqual({
			entries: [
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: { kind: "service_account", id: admin.serviceAccountId },
					apiTokenId: admin.apiTokenId,
					operation: "core.createServiceAccountApiToken",
					workspace: null,
					result: "denied",
					reason: "instance_admin_service_account",
					member: {
						kind: "service_account",
						id: secondAdmin.serviceAccountId,
					},
				},
			],
			nextCursor: null,
		});
	});
});

async function createScopedAdminToken(
	api: ApiInstance,
	adminToken: string,
	operations: readonly string[],
): Promise<z.infer<typeof createdApiToken>> {
	const created = await callOnInstance(api, adminToken, "core.createApiToken", {
		validDays: 7,
		operations,
		workspaces: null,
	});
	return createdApiToken.parse(await created.json());
}

async function countApiTokensOf(
	api: ApiInstance,
	serviceAccount: string,
): Promise<unknown> {
	return api.database
		.sql`SELECT count(*)::int AS count FROM core.api_tokens WHERE service_account_id = ${serviceAccount}`;
}

describe("creating an API token of a service account with a token limited to operations", () => {
	test.each([
		{
			case: "a token without a scope",
			validDays: 7,
			operations: null,
			detail:
				"a token cannot create a token for operations outside its own scope",
		},
		{
			case: "a token for an operation outside its own scope",
			validDays: 7,
			operations: ["core.listWorkspaces", "core.listApiTokens"],
			detail:
				"a token cannot create a token for operations outside its own scope",
		},
		{
			case: "a token that expires after itself",
			validDays: 8,
			operations: ["core.listWorkspaces"],
			detail: "a token cannot create a token that expires after itself",
		},
	])("rejects $case", async ({ validDays, operations, detail }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const scoped = await createScopedAdminToken(api, admin.token, [
			"core.createServiceAccountApiToken",
			"core.listWorkspaces",
		]);

		const response = await callOnInstance(
			api,
			scoped.token,
			"core.createServiceAccountApiToken",
			{ serviceAccount: agent, validDays, operations, workspaces: null },
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.token_scope_exceeded",
			detail,
		});
		expect(await countApiTokensOf(api, agent)).toEqual([{ count: 0 }]);
	});

	test("leaves a denied audit entry of the token that tried, naming the service account it was for", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const scoped = await createScopedAdminToken(api, admin.token, [
			"core.createServiceAccountApiToken",
		]);
		await createApiTokenOf(api, scoped.token, agent);

		const audit = await instanceAudit(api, admin.token);

		expect(audit).toMatchObject({
			entries: [
				{
					id: expect.any(String),
					occurredAt: "2026-11-26T08:00:00.000Z",
					actor: { kind: "service_account", id: admin.serviceAccountId },
					apiTokenId: scoped.id,
					operation: "core.createServiceAccountApiToken",
					workspace: null,
					result: "denied",
					reason: "token_scope_exceeded",
					member: { kind: "service_account", id: agent },
				},
				{ operation: "core.createApiToken", result: "succeeded" },
				{ operation: "core.createServiceAccount", result: "succeeded" },
			],
			nextCursor: null,
		});
	});

	test("creates a token within the scope and the validity of the token of the call", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const scoped = await createScopedAdminToken(api, admin.token, [
			"core.createServiceAccountApiToken",
			"core.listWorkspaces",
		]);

		const response = await callOnInstance(
			api,
			scoped.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: agent,
				validDays: 7,
				operations: ["core.listWorkspaces"],
				workspaces: null,
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			serviceAccount: agent,
			expiresAt: "2026-12-03T08:00:00.000Z",
			operations: ["core.listWorkspaces"],
		});
	});

	test("leaves a token without a scope free to create a token that outlives it", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: agent,
				validDays: 60,
				operations: null,
				workspaces: null,
			},
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			expiresAt: "2027-01-25T08:00:00.000Z",
			operations: null,
		});
	});
});

async function createTokenOf(
	api: ApiInstance,
	adminToken: string,
	serviceAccount: string,
): Promise<z.infer<typeof createdApiToken>> {
	const created = await createApiTokenOf(api, adminToken, serviceAccount);
	return createdApiToken.parse(await created.json());
}

function listWorkspacesWith(
	api: ApiInstance,
	token: string,
): Promise<Response> {
	return callOnInstance(api, token, "core.listWorkspaces", {
		limit: 10,
		cursor: null,
	});
}

describe("revoking an API token of a service account", () => {
	test("ends the token and audits the service account and the token as the subject", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const leaked = await createTokenOf(api, admin.token, agent);
		api.setClock(new Date("2026-11-27T08:00:00.000Z"));

		const response = await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{ serviceAccount: agent, id: leaked.id },
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			serviceAccount: agent,
			id: leaked.id,
			revokedAt: "2026-11-27T08:00:00.000Z",
		});
		expect((await listWorkspacesWith(api, leaked.token)).status).toBe(401);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					apiTokenId: admin.apiTokenId,
					operation: "core.revokeServiceAccountApiToken",
					workspace: null,
					result: "succeeded",
					member: { kind: "service_account", id: agent },
					subjectApiTokenId: leaked.id,
				},
				{ operation: "core.createServiceAccountApiToken" },
				{ operation: "core.createServiceAccount" },
			],
		});
	});

	test("ends the tokens the service account created with it and leaves its other tokens", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const leaked = await createTokenOf(api, admin.token, agent);
		const kept = await createTokenOf(api, admin.token, agent);
		const createdWithLeaked = await callOnInstance(
			api,
			leaked.token,
			"core.createApiToken",
			{ validDays: 1, operations: null, workspaces: null },
		);
		const descendant = createdApiToken.parse(await createdWithLeaked.json());

		await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{
				serviceAccount: agent,
				id: leaked.id,
			},
		);

		const statuses: number[] = [];
		for (const token of [leaked.token, descendant.token, kept.token])
			statuses.push((await listWorkspacesWith(api, token)).status);
		expect(statuses).toEqual([401, 401, 200]);
	});

	test("answers a second revocation with the time of the first", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const leaked = await createTokenOf(api, admin.token, agent);
		const revoke = () =>
			callOnInstance(api, admin.token, "core.revokeServiceAccountApiToken", {
				serviceAccount: agent,
				id: leaked.id,
			});
		await revoke();
		api.setClock(new Date("2026-11-27T08:00:00.000Z"));

		const response = await revoke();

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			revokedAt: "2026-11-26T08:00:00.000Z",
		});
	});

	test.each([
		{
			case: "a service account that does not exist",
			serviceAccount: () => "00000000-0000-4000-8000-00000000ffff",
			status: 404,
			code: "core.service_account_not_found",
		},
		{
			case: "a token that belongs to another service account",
			serviceAccount: (other: string) => other,
			status: 404,
			code: "core.api_token_not_found",
		},
	])("rejects $case", async ({ serviceAccount, status, code }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const other = await createServiceAccount(api, admin.token, "review agent");
		const token = await createTokenOf(api, admin.token, agent);

		const response = await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{ serviceAccount: serviceAccount(other), id: token.id },
		);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ code });
		expect((await listWorkspacesWith(api, token.token)).status).toBe(200);
	});

	test("denies a token of a service account that is an instance admin, so that no limited token locks an instance admin out", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const secondAdmin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{
				serviceAccount: secondAdmin.serviceAccountId,
				id: secondAdmin.apiTokenId,
			},
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.instance_admin_service_account",
		});
		expect((await listWorkspacesWith(api, secondAdmin.token)).status).toBe(200);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.revokeServiceAccountApiToken",
					result: "denied",
					reason: "instance_admin_service_account",
					member: {
						kind: "service_account",
						id: secondAdmin.serviceAccountId,
					},
				},
			],
			nextCursor: null,
		});
	});
});

describe("listing the API tokens of a service account", () => {
	test("names its tokens with scope, expiry and revocation, the newest first, page by page, and no token of another", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const first = await createTokenOf(api, admin.token, agent);
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));
		const second = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: agent,
				validDays: 1,
				operations: ["core.listWorkspaces"],
				workspaces: [API_INSTANCE_WORKSPACE],
			},
		);
		const scoped = createdApiToken.parse(await second.json());
		api.setClock(new Date("2026-11-26T10:00:00.000Z"));
		const third = await createTokenOf(api, admin.token, agent);
		await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{
				serviceAccount: agent,
				id: third.id,
			},
		);
		const list = async (cursor: string | null) => {
			const response = await callOnInstance(
				api,
				admin.token,
				"core.listServiceAccountApiTokens",
				{ serviceAccount: agent, limit: 2, cursor },
			);
			return listedApiTokens.parse(await response.json());
		};

		const firstPage = await list(null);
		const secondPage = await list(firstPage.nextCursor);

		expect(firstPage.apiTokens).toEqual([
			{
				id: third.id,
				createdAt: "2026-11-26T10:00:00.000Z",
				expiresAt: "2026-12-03T10:00:00.000Z",
				revokedAt: "2026-11-26T10:00:00.000Z",
				operations: null,
				workspaces: null,
			},
			{
				id: scoped.id,
				createdAt: "2026-11-26T09:00:00.000Z",
				expiresAt: "2026-11-27T09:00:00.000Z",
				revokedAt: null,
				operations: ["core.listWorkspaces"],
				workspaces: [API_INSTANCE_WORKSPACE],
			},
		]);
		expect(secondPage).toEqual({
			apiTokens: [
				{
					id: first.id,
					createdAt: "2026-11-26T08:00:00.000Z",
					expiresAt: "2026-12-03T08:00:00.000Z",
					revokedAt: null,
					operations: null,
					workspaces: null,
				},
			],
			nextCursor: null,
		});
	});

	test("rejects a service account that does not exist", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.listServiceAccountApiTokens",
			{
				serviceAccount: "00000000-0000-4000-8000-00000000ffff",
				limit: 2,
				cursor: null,
			},
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "core.service_account_not_found",
		});
	});

	test("rejects a cursor that names no position in the list", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.listServiceAccountApiTokens",
			{
				serviceAccount: admin.serviceAccountId,
				limit: 2,
				cursor: "not-a-cursor",
			},
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.invalid_cursor",
		});
	});
});

describe("renaming a service account", () => {
	test("answers with the new name, lists it and audits the service account as the subject", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await callOnInstance(
			api,
			admin.token,
			"core.renameServiceAccount",
			{ serviceAccount: agent, name: "  intake agent " },
		);

		expect(response.status).toBe(200);
		const renamed = {
			id: agent,
			name: "intake agent",
			plugin: null,
			createdAt: "2026-11-26T08:00:00.000Z",
			deactivatedAt: null,
		};
		expect(await response.json()).toEqual(renamed);
		const listed = await listServiceAccounts(api, admin.token, null);
		expect(listed.serviceAccounts).toContainEqual(renamed);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.renameServiceAccount",
					workspace: null,
					result: "succeeded",
					member: { kind: "service_account", id: agent },
				},
				{ operation: "core.createServiceAccount" },
			],
		});
	});

	test.each([
		{
			case: "an empty name",
			serviceAccount: (agent: string) => agent,
			name: "  ",
			status: 400,
			code: "invalid_input",
		},
		{
			case: "a service account that does not exist",
			serviceAccount: () => "00000000-0000-4000-8000-00000000ffff",
			name: "intake agent",
			status: 404,
			code: "core.service_account_not_found",
		},
	])("rejects $case", async ({ serviceAccount, name, status, code }) => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");

		const response = await callOnInstance(
			api,
			admin.token,
			"core.renameServiceAccount",
			{ serviceAccount: serviceAccount(agent), name },
		);

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({ code });
		expect(
			await api.database
				.sql`SELECT name FROM core.service_accounts WHERE id = ${agent}`,
		).toEqual([{ name: "triage agent" }]);
	});
});

function deactivate(
	api: ApiInstance,
	adminToken: string,
	serviceAccount: string,
): Promise<Response> {
	return callOnInstance(api, adminToken, "core.deactivateServiceAccount", {
		serviceAccount,
	});
}

describe("deactivating a service account", () => {
	test("ends its tokens at once, keeps it in the list as deactivated and keeps what it did in the audit", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const token = await createTokenOf(api, admin.token, agent);
		await callOnInstance(api, token.token, "core.createApiToken", {
			validDays: 1,
			operations: null,
			workspaces: null,
		});
		api.setClock(new Date("2026-11-27T08:00:00.000Z"));

		const response = await deactivate(api, admin.token, agent);

		expect(response.status).toBe(200);
		const deactivated = {
			id: agent,
			name: "triage agent",
			plugin: null,
			createdAt: "2026-11-26T08:00:00.000Z",
			deactivatedAt: "2026-11-27T08:00:00.000Z",
		};
		expect(await response.json()).toEqual(deactivated);
		expect((await listWorkspacesWith(api, token.token)).status).toBe(401);
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "request not authenticated",
				reason: "deactivated_service_account",
			}),
		);
		const listed = await listServiceAccounts(api, admin.token, null);
		expect(listed.serviceAccounts).toContainEqual(deactivated);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.deactivateServiceAccount",
					workspace: null,
					result: "succeeded",
					member: { kind: "service_account", id: agent },
				},
				{
					actor: { kind: "service_account", id: agent },
					operation: "core.createApiToken",
				},
				{ operation: "core.createServiceAccountApiToken" },
				{ operation: "core.createServiceAccount" },
			],
		});
	});

	test("lists its tokens as revoked at the deactivation, keeping an earlier revocation and an expiry", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const expired = await callOnInstance(
			api,
			admin.token,
			"core.createServiceAccountApiToken",
			{
				serviceAccount: agent,
				validDays: 1,
				operations: null,
				workspaces: null,
			},
		);
		const expiredId = createdApiToken.parse(await expired.json()).id;
		const revoked = await createTokenOf(api, admin.token, agent);
		await callOnInstance(
			api,
			admin.token,
			"core.revokeServiceAccountApiToken",
			{
				serviceAccount: agent,
				id: revoked.id,
			},
		);
		api.setClock(new Date("2026-11-28T08:00:00.000Z"));
		const active = await createTokenOf(api, admin.token, agent);
		const createdByAgent = await callOnInstance(
			api,
			active.token,
			"core.createApiToken",
			{ validDays: 1, operations: null, workspaces: null },
		);
		const createdByAgentId = createdApiToken.parse(
			await createdByAgent.json(),
		).id;
		api.setClock(new Date("2026-11-28T09:00:00.000Z"));
		await deactivate(api, admin.token, agent);

		const response = await callOnInstance(
			api,
			admin.token,
			"core.listServiceAccountApiTokens",
			{ serviceAccount: agent, limit: 10, cursor: null },
		);

		const listed = z
			.object({
				apiTokens: z.array(
					z.object({ id: z.string(), revokedAt: z.unknown() }),
				),
			})
			.parse(await response.json());
		expect(
			listed.apiTokens.map(({ id, revokedAt }) => ({ id, revokedAt })),
		).toEqual([
			{ id: createdByAgentId, revokedAt: "2026-11-28T09:00:00.000Z" },
			{ id: active.id, revokedAt: "2026-11-28T09:00:00.000Z" },
			{ id: revoked.id, revokedAt: "2026-11-26T08:00:00.000Z" },
			{ id: expiredId, revokedAt: null },
		]);
	});

	test("answers a second deactivation with the time of the first", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		await deactivate(api, admin.token, agent);
		api.setClock(new Date("2026-11-27T08:00:00.000Z"));

		const response = await deactivate(api, admin.token, agent);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			deactivatedAt: "2026-11-26T08:00:00.000Z",
		});
	});

	test("lets the instance admin create no further token for it", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		await deactivate(api, admin.token, agent);

		const response = await createApiTokenOf(api, admin.token, agent);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.service_account_deactivated",
		});
		expect(await countApiTokensOf(api, agent)).toEqual([{ count: 0 }]);
	});

	test("lets the instance admin grant it no further membership and keeps the one it has", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const grant = (role: string) =>
			api.post(
				`/api/workspaces/${API_INSTANCE_WORKSPACE}/operations/core.grantMembership`,
				JSON.stringify({
					actor: { kind: "service_account", id: agent },
					role,
				}),
				{ Authorization: `Bearer ${admin.token}` },
			);
		await grant("viewer");
		await deactivate(api, admin.token, agent);

		const response = await grant("owner");

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.service_account_deactivated",
		});
		expect(
			await api.database
				.sql`SELECT role FROM core.memberships WHERE actor_id = ${agent}`,
		).toEqual([{ role: "viewer" }]);
	});

	test("lets a call of the service account that was accepted before create no further token", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		await deactivate(api, admin.token, agent);

		const result = await api.invoke({
			operation: "core.createApiToken",
			actor: { kind: "service_account", id: actorId(agent) },
			apiToken: null,
			idempotencyKey: null,
			workspace: null,
			input: { validDays: 1, operations: null, workspaces: null },
			correlationId: "accepted-before-the-deactivation",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.service_account_deactivated" },
		});
		expect(await countApiTokensOf(api, agent)).toEqual([{ count: 0 }]);
	});

	test("rejects a service account that does not exist", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await deactivate(
			api,
			admin.token,
			"00000000-0000-4000-8000-00000000ffff",
		);

		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({
			code: "core.service_account_not_found",
		});
	});

	test("denies a service account that is an instance admin, so that no limited token locks an instance admin out", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const secondAdmin = await api.issueInstanceAdminToken();

		const response = await deactivate(
			api,
			admin.token,
			secondAdmin.serviceAccountId,
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.instance_admin_service_account",
		});
		expect((await listWorkspacesWith(api, secondAdmin.token)).status).toBe(200);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: admin.serviceAccountId },
					operation: "core.deactivateServiceAccount",
					result: "denied",
					reason: "instance_admin_service_account",
					member: {
						kind: "service_account",
						id: secondAdmin.serviceAccountId,
					},
				},
			],
			nextCursor: null,
		});
	});
});

const listedServiceAccounts = z.object({
	serviceAccounts: z.array(z.unknown()),
	nextCursor: z.string().nullable(),
});

async function listServiceAccounts(
	api: ApiInstance,
	adminToken: string,
	cursor: string | null,
): Promise<z.infer<typeof listedServiceAccounts>> {
	const response = await callOnInstance(
		api,
		adminToken,
		"core.listServiceAccounts",
		{ limit: 2, cursor },
	);
	return listedServiceAccounts.parse(await response.json());
}

describe("listing service accounts", () => {
	test("names every service account with its name and creation, the newest first, page by page", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		api.setClock(new Date("2026-11-26T09:00:00.000Z"));
		const triage = await createServiceAccount(api, admin.token, "triage");
		const review = await createServiceAccount(api, admin.token, "review");
		api.setClock(new Date("2026-11-26T10:00:00.000Z"));
		const deploy = await createServiceAccount(api, admin.token, "deploy");

		const first = await listServiceAccounts(api, admin.token, null);
		const second = await listServiceAccounts(
			api,
			admin.token,
			first.nextCursor,
		);

		expect(first.serviceAccounts).toEqual([
			{
				id: deploy,
				name: "deploy",
				plugin: null,
				createdAt: "2026-11-26T10:00:00.000Z",
				deactivatedAt: null,
			},
			{
				id: review,
				name: "review",
				plugin: null,
				createdAt: "2026-11-26T09:00:00.000Z",
				deactivatedAt: null,
			},
		]);
		expect(second).toEqual({
			serviceAccounts: [
				{
					id: triage,
					name: "triage",
					plugin: null,
					createdAt: "2026-11-26T09:00:00.000Z",
					deactivatedAt: null,
				},
				{
					id: admin.serviceAccountId,
					name: "agent 1",
					plugin: null,
					createdAt: "2026-11-26T08:00:00.000Z",
					deactivatedAt: null,
				},
			],
			nextCursor: null,
		});
	});

	test("rejects a cursor that names no position in the list", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();

		const response = await callOnInstance(
			api,
			admin.token,
			"core.listServiceAccounts",
			{ limit: 2, cursor: "not-a-cursor" },
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			code: "core.invalid_cursor",
		});
	});
});

const PASSWORD = "correct horse battery staple";

const SESSION_PATH = "/api/session";

const SESSION_COOKIE = "__Host-workbench-session";

const JSON_BODY = { "Content-Type": "application/json" };

const openedSession = z.object({ csrfToken: z.string() });

async function sessionHeadersOf(
	api: ApiInstance,
	name: string,
): Promise<Record<string, string>> {
	const response = await api.post(
		SESSION_PATH,
		JSON.stringify({ name, password: PASSWORD }),
		JSON_BODY,
	);
	const cookie = Bun.Cookie.parse(response.headers.get("Set-Cookie") ?? "");
	const { csrfToken } = openedSession.parse(await response.json());
	return {
		Cookie: `${cookie.name}=${cookie.value}`,
		"X-CSRF-Token": csrfToken,
	};
}

async function logInAsInstanceAdmin(
	api: ApiInstance,
	name: string,
): Promise<{
	readonly user: string;
	readonly headers: Record<string, string>;
}> {
	const user = await api.createInstanceAdminUser(name, PASSWORD);
	return { user, headers: await sessionHeadersOf(api, name) };
}

const MANAGING_OPERATIONS = [
	{ operation: "core.createServiceAccount", input: { name: "intruder" } },
	{
		operation: "core.listServiceAccounts",
		input: { limit: 10, cursor: null },
	},
	{
		operation: "core.createServiceAccountApiToken",
		input: {
			serviceAccount: "00000000-0000-4000-8000-000000000001",
			validDays: 7,
			operations: null,
			workspaces: null,
		},
	},
	{
		operation: "core.renameServiceAccount",
		input: {
			serviceAccount: "00000000-0000-4000-8000-000000000001",
			name: "intruder",
		},
	},
	{
		operation: "core.deactivateServiceAccount",
		input: { serviceAccount: "00000000-0000-4000-8000-000000000001" },
	},
	{
		operation: "core.listServiceAccountApiTokens",
		input: {
			serviceAccount: "00000000-0000-4000-8000-000000000001",
			limit: 10,
			cursor: null,
		},
	},
	{
		operation: "core.revokeServiceAccountApiToken",
		input: {
			serviceAccount: "00000000-0000-4000-8000-000000000001",
			id: "00000000-0000-4000-8000-000000000002",
		},
	},
];

async function countAccountsAndTokens(api: ApiInstance): Promise<unknown> {
	return api.database.sql`
		SELECT
			(SELECT count(*)::int FROM core.service_accounts) AS service_accounts,
			(SELECT count(*)::int FROM core.api_tokens) AS api_tokens`;
}

describe("managing service accounts without being instance admin", () => {
	test.each(MANAGING_OPERATIONS)(
		"denies $operation to an owner of a workspace",
		async ({ operation, input }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			const owner = await api.issueIdentifiedToken("owner");

			const response = await callOnInstance(api, owner.token, operation, input);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: "not_instance_admin",
			});
			expect(await countAccountsAndTokens(api)).toEqual([
				{ service_accounts: 2, api_tokens: 2 },
			]);
			expect(await instanceAudit(api, admin.token)).toMatchObject({
				entries: [
					{
						actor: { kind: "service_account", id: owner.serviceAccountId },
						operation,
						result: "denied",
						reason: "not_instance_admin",
					},
				],
			});
		},
	);

	test.each(MANAGING_OPERATIONS)(
		"denies $operation to a user with a session",
		async ({ operation, input }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			const user = await api.createUser("mallory", PASSWORD);
			const headers = await sessionHeadersOf(api, "mallory");

			const response = await api.post(
				`/api/operations/${operation}`,
				JSON.stringify(input),
				headers,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: "not_instance_admin",
			});
			expect(await countAccountsAndTokens(api)).toEqual([
				{ service_accounts: 1, api_tokens: 1 },
			]);
			expect(await instanceAudit(api, admin.token)).toMatchObject({
				entries: [
					{
						actor: { kind: "user", id: user },
						operation,
						result: "denied",
						reason: "not_instance_admin",
					},
					{ actor: { kind: "user", id: user }, result: "logged_in" },
				],
			});
		},
	);
});

describe("managing service accounts with a token of the instance admin", () => {
	test.each(MANAGING_OPERATIONS)(
		"denies $operation to a token whose scope leaves the operation out",
		async ({ operation, input }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			const created = await callOnInstance(
				api,
				admin.token,
				"core.createApiToken",
				{ validDays: 7, operations: ["core.listWorkspaces"], workspaces: null },
			);
			const scoped = createdApiToken.parse(await created.json());

			const response = await callOnInstance(
				api,
				scoped.token,
				operation,
				input,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: "operation_outside_token_scope",
			});
			expect(await countAccountsAndTokens(api)).toEqual([
				{ service_accounts: 1, api_tokens: 2 },
			]);
			expect(await instanceAudit(api, admin.token)).toMatchObject({
				entries: [
					{
						actor: { kind: "service_account", id: admin.serviceAccountId },
						apiTokenId: scoped.id,
						operation,
						result: "denied",
						reason: "operation_outside_token_scope",
					},
					{ operation: "core.createApiToken" },
				],
			});
		},
	);

	test.each(MANAGING_OPERATIONS)(
		"denies $operation to a token that is limited to workspaces",
		async ({ operation, input }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			const created = await callOnInstance(
				api,
				admin.token,
				"core.createApiToken",
				{
					validDays: 7,
					operations: null,
					workspaces: [API_INSTANCE_WORKSPACE],
				},
			);
			const scoped = createdApiToken.parse(await created.json());

			const response = await callOnInstance(
				api,
				scoped.token,
				operation,
				input,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				code: "instance_outside_token_scope",
			});
			expect(await countAccountsAndTokens(api)).toEqual([
				{ service_accounts: 1, api_tokens: 2 },
			]);
			expect(await instanceAudit(api, admin.token)).toMatchObject({
				entries: [
					{
						actor: { kind: "service_account", id: admin.serviceAccountId },
						apiTokenId: scoped.id,
						operation,
						result: "denied",
						reason: "instance_outside_token_scope",
					},
					{ operation: "core.createApiToken" },
				],
			});
		},
	);
});

describe("a service account", () => {
	test.each([
		{
			case: "its API token",
			password: (token: string) => token,
		},
		{
			case: "the password of a user",
			password: () => PASSWORD,
		},
	])(
		"is no user the login finds under its name, with $case as the password",
		async ({ password }) => {
			const api = await startInstance();
			const admin = await api.issueInstanceAdminToken();
			await api.createUser("alice", PASSWORD);
			const agent = await createServiceAccount(
				api,
				admin.token,
				"triage agent",
			);
			const created = await createApiTokenOf(api, admin.token, agent);
			const { token } = createdApiToken.parse(await created.json());

			const response = await api.post(
				SESSION_PATH,
				JSON.stringify({ name: "triage agent", password: password(token) }),
				JSON_BODY,
			);

			expect(response.status).toBe(401);
			expect(response.headers.has("Set-Cookie")).toBe(false);
			expect(await instanceAudit(api, admin.token)).toMatchObject({
				entries: [
					{ actor: null, result: "login_failed", reason: "unknown_user" },
					{ operation: "core.createServiceAccountApiToken" },
					{ operation: "core.createServiceAccount" },
				],
				nextCursor: null,
			});
		},
	);

	test("leaves its name to a user, who logs in as the user and not as the service account", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "alice");
		const user = await api.createUser("alice", PASSWORD);

		const response = await api.post(
			SESSION_PATH,
			JSON.stringify({ name: "alice", password: PASSWORD }),
			JSON_BODY,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			user: { id: user, name: "alice" },
		});
		expect(user).not.toBe(agent);
		expect(await instanceAudit(api, admin.token)).toMatchObject({
			entries: [
				{ actor: { kind: "user", id: user }, result: "logged_in" },
				{ operation: "core.createServiceAccount" },
			],
			nextCursor: null,
		});
	});

	test("opens no session with its API token as the session cookie", async () => {
		const api = await startInstance();
		const admin = await api.issueInstanceAdminToken();
		const agent = await createServiceAccount(api, admin.token, "triage agent");
		const created = await createApiTokenOf(api, admin.token, agent);
		const { token } = createdApiToken.parse(await created.json());

		const response = await fetch(`${api.url}${SESSION_PATH}`, {
			headers: { Cookie: `${SESSION_COOKIE}=${token}` },
		});

		expect(response.status).toBe(401);
	});

	test("is told apart from a user in the audit of what each of them did", async () => {
		const api = await startInstance();
		const reader = await api.issueInstanceAdminToken();
		const human = await logInAsInstanceAdmin(api, "alice");
		const createdAccount = await api.post(
			"/api/operations/core.createServiceAccount",
			JSON.stringify({ name: "triage agent" }),
			human.headers,
		);
		const agent = createdServiceAccount.parse(await createdAccount.json()).id;
		const createdToken = await api.post(
			"/api/operations/core.createServiceAccountApiToken",
			JSON.stringify({
				serviceAccount: agent,
				validDays: 7,
				operations: null,
				workspaces: null,
			}),
			human.headers,
		);
		const agentToken = createdApiToken.parse(await createdToken.json());

		await callOnInstance(api, agentToken.token, "core.createApiToken", {
			validDays: 1,
			operations: null,
			workspaces: null,
		});

		expect(await instanceAudit(api, reader.token)).toMatchObject({
			entries: [
				{
					actor: { kind: "service_account", id: agent },
					apiTokenId: agentToken.id,
					operation: "core.createApiToken",
				},
				{
					actor: { kind: "user", id: human.user },
					apiTokenId: null,
					operation: "core.createServiceAccountApiToken",
					member: { kind: "service_account", id: agent },
				},
				{
					actor: { kind: "user", id: human.user },
					apiTokenId: null,
					operation: "core.createServiceAccount",
					member: { kind: "service_account", id: agent },
				},
				{ actor: { kind: "user", id: human.user }, result: "logged_in" },
			],
		});
	});
});
