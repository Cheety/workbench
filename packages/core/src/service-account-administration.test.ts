import { afterEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { type ApiInstance, startApiInstance } from "./testing/api-instance.ts";

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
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
			createdAt: "2026-11-26T08:00:00.000Z",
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

describe("managing service accounts without being instance admin", () => {
	test.each([
		{ operation: "core.createServiceAccount", input: { name: "intruder" } },
	])(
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
			expect(
				await api.database
					.sql`SELECT count(*)::int AS count FROM core.service_accounts WHERE id NOT IN (${admin.serviceAccountId}, ${owner.serviceAccountId})`,
			).toEqual([{ count: 0 }]);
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
});
