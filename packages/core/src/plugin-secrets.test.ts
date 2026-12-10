import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	defineOperation,
	definePlugin,
	defineRight,
	SECRET_SCOPES,
	SECRETS_CAPABILITY,
	UndeclaredCapabilityError,
	workspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import type { PluginPackage } from "./kernel.ts";
import { grantMembership } from "./memberships.ts";
import type { OperationResult } from "./operation-pipeline.ts";
import { roleName } from "./role-name.ts";
import { keepSecret, type SecretHolder } from "./secrets.ts";
import { SecretsKey } from "./secrets-key.ts";
import {
	API_INSTANCE_WORKSPACE,
	type ApiInstance,
	startApiInstance,
} from "./testing/api-instance.ts";
import { countingRandomBytes, testSecretsKey } from "./testing/secrets-key.ts";
import { createWorkspace } from "./workspaces.ts";

const PASSWORD = "correct horse battery staple";

const OTHER_WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000bbbb");

const KEPT_AT = new Date("2026-11-26T08:00:00.000Z");

const OTHER_SECRETS_KEY = SecretsKey.fromBase64(
	"b3RoZXItc2VjcmV0cy1rZXktb2Ytd29ya2JlbmNoLTM=",
	countingRandomBytes(),
);

const tokenRead = defineRight({
	name: "acme/forge.token.read",
	defaultRoles: ["owner", "editor"],
});

const readToken = defineOperation({
	name: "readToken",
	kind: "query",
	target: "workspace",
	right: tokenRead.name,
	input: z.object({ scope: z.enum(SECRET_SCOPES), name: z.string() }),
	output: z.object({ value: z.string().nullable() }),
	execute: async ({ scope, name }, ctx) => {
		const secret = await ctx.findSecret(scope, name);
		return { value: secret === null ? null : secret.reveal() };
	},
});

const renderToken = defineOperation({
	name: "renderToken",
	kind: "query",
	target: "workspace",
	right: tokenRead.name,
	input: z.object({ name: z.string() }),
	output: z.object({ rendered: z.string() }),
	execute: async ({ name }, ctx) => {
		const secret = await ctx.findSecret("user", name);
		return {
			rendered: [
				JSON.stringify({ secret }),
				String(secret),
				Bun.inspect(secret),
			].join(" "),
		};
	},
});

const forge: PluginPackage = {
	packageName: "@acme/plugin-forge",
	pluginId: "acme/forge",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/forge", capabilities: [SECRETS_CAPABILITY] },
			rights: [tokenRead],
			operations: [readToken, renderToken],
		}),
};

const snoopRead = defineRight({
	name: "acme/snoop.token.read",
	defaultRoles: ["owner", "editor"],
});

const askForToken = defineOperation({
	name: "askForToken",
	kind: "query",
	target: "workspace",
	right: snoopRead.name,
	input: z.object({ name: z.string() }),
	output: z.object({ isRefused: z.boolean() }),
	execute: async ({ name }, ctx) => {
		try {
			await ctx.findSecret("user", name);
			return { isRefused: false };
		} catch (error) {
			if (error instanceof UndeclaredCapabilityError)
				return { isRefused: true };
			throw error;
		}
	},
});

const snoop: PluginPackage = {
	packageName: "@acme/plugin-snoop",
	pluginId: "acme/snoop",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/snoop" },
			rights: [snoopRead],
			operations: [{ ...readToken, right: snoopRead.name }, askForToken],
		}),
};

const instances: ApiInstance[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) await instance.stop();
});

async function startInstanceUnder(
	secretsKey: SecretsKey,
): Promise<ApiInstance> {
	const instance = await startApiInstance([forge, snoop], {
		oidcFetch: null,
		secretsKey,
	});
	instances.push(instance);
	return instance;
}

async function startInstance(): Promise<ApiInstance> {
	return startInstanceUnder(testSecretsKey());
}

async function memberUser(api: ApiInstance, name: string): Promise<Actor> {
	const actor: Actor = {
		kind: "user",
		id: await api.createUser(name, PASSWORD),
	};
	await grantMembership(api.database.sql, {
		workspace: API_INSTANCE_WORKSPACE,
		actor,
		role: roleName("editor"),
		createdAt: KEPT_AT,
	});
	return actor;
}

async function memberServiceAccount(api: ApiInstance): Promise<Actor> {
	const { serviceAccountId } = await api.issueIdentifiedToken("editor");
	return { kind: "service_account", id: serviceAccountId };
}

function invoke(
	api: ApiInstance,
	actor: Actor,
	operation: string,
	{ workspace, input }: { readonly workspace: string | null; input: unknown },
): Promise<OperationResult> {
	return api.invoke({
		operation,
		actor,
		apiToken: null,
		idempotencyKey: null,
		workspace,
		input,
		correlationId: operation,
	});
}

async function keepPersonalSecret(
	api: ApiInstance,
	actor: Actor,
	value: string,
): Promise<void> {
	const result = await invoke(api, actor, "core.setPersonalSecret", {
		workspace: null,
		input: { name: "forge.token", value },
	});
	if (!result.ok) throw new Error(`not kept: ${result.failure.code}`);
}

async function keepOf(
	api: ApiInstance,
	holder: SecretHolder,
	value: string,
): Promise<void> {
	await keepSecret(api.database.sql, testSecretsKey(), {
		id: crypto.randomUUID(),
		secret: { holder, name: "forge.token", value, at: KEPT_AT },
	});
}

async function tokenIn(
	api: ApiInstance,
	actor: Actor,
	scope: string,
	workspace: string = API_INSTANCE_WORKSPACE,
): Promise<unknown> {
	return invoke(api, actor, "acme/forge.readToken", {
		workspace,
		input: { scope, name: "forge.token" },
	});
}

const storedSecretRow = z.object({
	id: z.string(),
	scope: z.string(),
	workspace_id: z.string().nullable(),
	user_id: z.string().nullable(),
	service_account_id: z.string().nullable(),
	name: z.string(),
	nonce: z.instanceof(Uint8Array),
	ciphertext: z.instanceof(Uint8Array),
	created_at: z.date(),
	updated_at: z.date(),
});

async function copySecrets(from: ApiInstance, to: ApiInstance): Promise<void> {
	const rows = z.array(storedSecretRow).parse(
		await from.database.sql`
			SELECT id, scope, workspace_id, user_id, service_account_id, name,
				nonce, ciphertext, created_at, updated_at
			FROM core.secrets`,
	);
	await to.database.sql`INSERT INTO core.secrets ${to.database.sql(rows)}`;
}

type SecretReader = {
	readonly api: ApiInstance;
	readonly alice: Actor;
};

async function readerOfCopiedSecret(
	secretsKey: SecretsKey,
): Promise<SecretReader> {
	const keeper = await startInstance();
	await keepPersonalSecret(
		keeper,
		await memberUser(keeper, "alice"),
		"ghp_alice",
	);
	const api = await startInstanceUnder(secretsKey);
	const alice = await memberUser(api, "alice");
	await copySecrets(keeper, api);
	return { api, alice };
}

describe("a secret a plugin reads with the secrets capability", () => {
	test("is the value the calling user keeps, in the scope user", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await keepPersonalSecret(api, alice, "ghp_alice");

		expect(await tokenIn(api, alice, "user")).toEqual({
			ok: true,
			output: { value: "ghp_alice" },
		});
	});

	test.each(["workspace", "instance", "service_account"])(
		"of a user is never reached through the scope %s",
		async (scope) => {
			const api = await startInstance();
			const alice = await memberUser(api, "alice");
			await keepPersonalSecret(api, alice, "ghp_alice");

			expect(await tokenIn(api, alice, scope)).toEqual({
				ok: true,
				output: { value: null },
			});
		},
	);

	test("of another user is never reached by the calling user", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		const bob = await memberUser(api, "bob");
		await keepPersonalSecret(api, bob, "ghp_bob");

		expect(await tokenIn(api, alice, "user")).toEqual({
			ok: true,
			output: { value: null },
		});
	});

	test("comes only from the scope asked for, without falling back to another", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await keepOf(api, { scope: "instance" }, "instance-token");
		await keepOf(
			api,
			{ scope: "workspace", workspace: API_INSTANCE_WORKSPACE },
			"workspace-token",
		);

		const found = {
			user: await tokenIn(api, alice, "user"),
			workspace: await tokenIn(api, alice, "workspace"),
			instance: await tokenIn(api, alice, "instance"),
		};

		expect(found).toEqual({
			user: { ok: true, output: { value: null } },
			workspace: { ok: true, output: { value: "workspace-token" } },
			instance: { ok: true, output: { value: "instance-token" } },
		});
	});

	test("of a workspace is reached only in that workspace", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await createWorkspace(api.database.sql, {
			id: OTHER_WORKSPACE,
			name: "Other",
			createdAt: KEPT_AT,
		});
		await keepOf(
			api,
			{ scope: "workspace", workspace: OTHER_WORKSPACE },
			"other-token",
		);

		expect(await tokenIn(api, alice, "workspace")).toEqual({
			ok: true,
			output: { value: null },
		});
	});

	test("of a service account is the one it keeps, in the scope service_account only", async () => {
		const api = await startInstance();
		const agent = await memberServiceAccount(api);
		await keepPersonalSecret(api, agent, "ghp_agent");

		const found = {
			serviceAccount: await tokenIn(api, agent, "service_account"),
			user: await tokenIn(api, agent, "user"),
		};

		expect(found).toEqual({
			serviceAccount: { ok: true, output: { value: "ghp_agent" } },
			user: { ok: true, output: { value: null } },
		});
	});

	test("renders as redacted unless the plugin reveals it", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await keepPersonalSecret(api, alice, "ghp_alice");

		const result = await invoke(api, alice, "acme/forge.renderToken", {
			workspace: API_INSTANCE_WORKSPACE,
			input: { name: "forge.token" },
		});

		expect(result).toEqual({
			ok: true,
			output: {
				rendered: expect.stringContaining('{"secret":"[redacted]"} [redacted]'),
			},
		});
		expect(JSON.stringify(result)).not.toContain("ghp_alice");
	});
});

describe("a secret whose ciphertext lies at another place than it was sealed for", () => {
	test("fails the operation without the plaintext in the answer or the log", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		const bob = await memberUser(api, "bob");
		await keepPersonalSecret(api, alice, "ghp_alice");
		await api.database.sql`
			UPDATE core.secrets SET user_id = ${bob.id} WHERE user_id = ${alice.id}`;

		const result = await tokenIn(api, bob, "user");

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "internal_error", kind: "internal" },
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				operation: "acme/forge.readToken",
				error: expect.objectContaining({ name: "UnopenableSecretError" }),
			}),
		);
		expect(JSON.stringify([result, api.logEntries])).not.toContain("ghp_alice");
	});
});

describe("a secret whose ciphertext is copied to another instance", () => {
	test("opens under the secrets key that sealed it", async () => {
		const { api, alice } = await readerOfCopiedSecret(testSecretsKey());

		const result = await tokenIn(api, alice, "user");

		expect(result).toEqual({ ok: true, output: { value: "ghp_alice" } });
	});

	test("fails the operation under another secrets key, without the plaintext in the answer or the log", async () => {
		const { api, alice } = await readerOfCopiedSecret(OTHER_SECRETS_KEY);

		const result = await tokenIn(api, alice, "user");

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "internal_error", kind: "internal" },
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				operation: "acme/forge.readToken",
				error: expect.objectContaining({ name: "UnopenableSecretError" }),
			}),
		);
		expect(JSON.stringify([result, api.logEntries])).not.toContain("ghp_alice");
	});
});

describe("a secret a plugin asks for without the secrets capability", () => {
	test("is refused, and the operation fails without the value", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await keepPersonalSecret(api, alice, "ghp_alice");

		const result = await invoke(api, alice, "acme/snoop.readToken", {
			workspace: API_INSTANCE_WORKSPACE,
			input: { scope: "user", name: "forge.token" },
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "internal_error", kind: "internal" },
		});
		expect(api.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				operation: "acme/snoop.readToken",
				error: expect.objectContaining({
					name: "UndeclaredCapabilityError",
				}),
			}),
		);
		expect(JSON.stringify([result, api.logEntries])).not.toContain("ghp_alice");
	});

	test("is refused with the UndeclaredCapabilityError of the SDK, which the plugin can catch", async () => {
		const api = await startInstance();
		const alice = await memberUser(api, "alice");
		await keepPersonalSecret(api, alice, "ghp_alice");

		const result = await invoke(api, alice, "acme/snoop.askForToken", {
			workspace: API_INSTANCE_WORKSPACE,
			input: { name: "forge.token" },
		});

		expect(result).toEqual({ ok: true, output: { isRefused: true } });
	});
});
