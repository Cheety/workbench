import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	DATABASE_CAPABILITY,
	defineCronJob,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	defineOperationContract,
	definePlugin,
	eventSubscriptionCapability,
	isOperationName,
	isWorkspaceId,
	OperationError,
	type WorkspaceId,
	workspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createJobQueue } from "./job-queue.ts";
import type { RunningPlugins } from "./kernel.ts";
import { grantMembership } from "./memberships.ts";
import { readMigrations } from "./migration-files.ts";
import { createOperationPipeline } from "./operation-pipeline.ts";
import { providePluginServiceAccounts } from "./plugin-service-accounts.ts";
import { roleName } from "./role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
	migrateSchemas,
} from "./schema-migrations.ts";
import { CORE_SCHEMA } from "./schema-name.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import { startInstancePlugins } from "./testing/instance-plugins.ts";
import {
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { EVERY_JOB } from "./worker-jobs.ts";
import { createWorkspace } from "./workspaces.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-9000-00000000a001"),
};

const createDigest = defineOperation({
	name: "createDigest",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: z.object({ title: z.string() }),
	output: z.object({ id: z.string() }),
	execute: async ({ title }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO digests (id, workspace_id, title) VALUES (${id}, ${ctx.workspace}, ${title})`;
		return { id };
	},
});

const countDigests = defineOperation({
	name: "countDigests",
	kind: "query",
	target: "workspace",
	right: "acme/digests.digest.read",
	input: z.object({}),
	output: z.object({ digests: z.number() }),
	execute: async (_input, ctx) => {
		const [row] =
			await ctx.sql`SELECT count(*)::int AS digests FROM digests WHERE workspace_id = ${ctx.workspace}`;
		return z.object({ digests: z.number() }).parse(row);
	},
});

const digestRequested = defineEvent({
	plugin: "acme/digests",
	name: "DigestRequested",
	version: 1,
	payload: z.object({ title: z.string() }),
});

const requestDigest = defineOperation({
	name: "requestDigest",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: z.object({ title: z.string() }),
	output: z.object({}),
	execute: async ({ title }, ctx) => {
		await ctx.publish(digestRequested, { title });
		return {};
	},
});

const compileDigest = defineJob({
	name: "compileDigest",
	payload: z.object({ title: z.string() }),
	maxAttempts: 3,
	run: async (job, ctx) => {
		await ctx.invoke("acme/digests.createDigest", {
			workspace: job.workspace,
			input: { title: job.payload.title },
		});
	},
});

const scheduleDigest = defineOperation({
	name: "scheduleDigest",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: z.object({ title: z.string() }),
	output: z.object({}),
	execute: async ({ title }, ctx) => {
		await ctx.enqueue(compileDigest, { title });
		return {};
	},
});

const refuseDigest = defineOperation({
	name: "refuseDigest",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: z.object({}),
	output: z.object({}),
	execute: async () => {
		throw new OperationError("conflict", "digest_taken", "the digest is taken");
	},
});

const invokeAsked = defineJob({
	name: "invokeAsked",
	payload: z.object({
		operation: z.string().refine(isOperationName),
		workspace: z.string().refine(isWorkspaceId),
		input: z.record(z.string(), z.unknown()),
	}),
	maxAttempts: 3,
	run: async ({ payload }, ctx) => {
		await ctx.invoke(payload.operation, {
			workspace: payload.workspace,
			input: payload.input,
		});
	},
});

const askInvocation = defineOperation({
	name: "askInvocation",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: invokeAsked.payload,
	output: z.object({}),
	execute: async (asked, ctx) => {
		await ctx.enqueue(invokeAsked, asked);
		return {};
	},
});

const createDigestContract = defineOperationContract(
	"acme/digests",
	createDigest,
);

const outdatedCreateDigestContract = defineOperationContract("acme/digests", {
	name: createDigest.name,
	input: createDigest.input,
	output: z.object({ digest: z.string() }),
});

const titleDigestAfterItsId = defineJob({
	name: "titleDigestAfterItsId",
	payload: z.object({}),
	maxAttempts: 3,
	run: async (job, ctx) => {
		const created = await ctx.invoke(createDigestContract, {
			workspace: job.workspace,
			input: { title: "untitled" },
		});
		await ctx.sql`UPDATE digests SET title = ${created.id} WHERE id = ${created.id}`;
	},
});

const titleDigestAfterItsOutdatedId = defineJob({
	name: "titleDigestAfterItsOutdatedId",
	payload: z.object({}),
	maxAttempts: 3,
	run: async (job, ctx) => {
		const created = await ctx.invoke(outdatedCreateDigestContract, {
			workspace: job.workspace,
			input: { title: "untitled" },
		});
		await ctx.sql`UPDATE digests SET title = ${created.digest} WHERE id = ${created.digest}`;
	},
});

const scheduleTitling = defineOperation({
	name: "scheduleTitling",
	kind: "mutation",
	target: "workspace",
	right: "acme/digests.digest.write",
	input: z.object({ contract: z.enum(["current", "outdated"]) }),
	output: z.object({}),
	execute: async ({ contract }, ctx) => {
		await ctx.enqueue(
			contract === "current"
				? titleDigestAfterItsId
				: titleDigestAfterItsOutdatedId,
			{},
		);
		return {};
	},
});

type DigestTargets = { workspaces: WorkspaceId[] };

function digests(targets: DigestTargets): PluginPackage {
	return {
		packageName: "@workbench/plugin-digests",
		pluginId: "acme/digests",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name: "acme/digests", capabilities: [DATABASE_CAPABILITY] },
				rights: [
					{
						name: "acme/digests.digest.read",
						defaultRoles: ["owner", "viewer"],
					},
					{
						name: "acme/digests.digest.write",
						defaultRoles: ["owner", "editor"],
					},
				],
				operations: [
					createDigest,
					countDigests,
					requestDigest,
					scheduleDigest,
					refuseDigest,
					askInvocation,
					scheduleTitling,
				],
				events: [digestRequested],
				jobs: [
					compileDigest,
					invokeAsked,
					titleDigestAfterItsId,
					titleDigestAfterItsOutdatedId,
				],
				cronJobs: [
					defineCronJob({
						name: "compileDigests",
						schedule: "* * * * *",
						maxAttempts: 3,
						run: async (_job, ctx) => {
							for (const workspace of targets.workspaces)
								await ctx.invoke("acme/digests.createDigest", {
									workspace,
									input: { title: "daily" },
								});
						},
					}),
				],
			}),
		loadMigrations: async () => [
			{
				name: "0001_create_digests.sql",
				sql: "CREATE TABLE digests (id uuid PRIMARY KEY, workspace_id uuid NOT NULL, title text NOT NULL);",
			},
		],
	};
}

const countMirrored = defineOperation({
	name: "countMirrored",
	kind: "query",
	target: "workspace",
	right: "acme/mirror.digest.read",
	input: z.object({}),
	output: z.object({ mirrored: z.number() }),
	execute: async (_input, ctx) => {
		const [row] = await ctx.sql`SELECT count(*)::int AS mirrored FROM mirrored`;
		return z.object({ mirrored: z.number() }).parse(row);
	},
});

const mirror: PluginPackage = {
	packageName: "@workbench/plugin-mirror",
	pluginId: "acme/mirror",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: {
				name: "acme/mirror",
				capabilities: [
					DATABASE_CAPABILITY,
					eventSubscriptionCapability(digestRequested),
				],
			},
			rights: [{ name: "acme/mirror.digest.read", defaultRoles: ["owner"] }],
			operations: [countMirrored],
			subscriptions: [
				defineEventSubscription({
					event: digestRequested,
					handle: async (event, ctx) => {
						await ctx.invoke("acme/digests.createDigest", {
							workspace: event.workspace,
							input: { title: event.payload.title },
						});
						await ctx.sql`INSERT INTO mirrored (event_id) VALUES (${event.id})`;
					},
				}),
			],
		}),
	loadMigrations: async () => [
		{
			name: "0001_create_mirrored.sql",
			sql: "CREATE TABLE mirrored (event_id uuid PRIMARY KEY);",
		},
	],
};

const harnesses: OperationHarness[] = [];

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOT_STOPPED = new AbortController().signal;

const OWNER: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-0000000000e1"),
};

const ONE_MINUTE_MS = 60_000;

function adjustableClock() {
	let current = new Date("2026-11-26T08:00:30.000Z");
	return {
		now: () => current,
		advanceBy: (ms: number) => {
			current = new Date(current.getTime() + ms);
		},
	};
}

const clocks = new WeakMap<
	OperationHarness,
	ReturnType<typeof adjustableClock>
>();

async function start(plugins: readonly PluginPackage[]) {
	const clock = adjustableClock();
	const harness = await startOperationHarness({
		plugins,
		instanceAdmins: [ADMIN],
		now: clock.now,
	});
	clocks.set(harness, clock);
	harnesses.push(harness);
	await harness.createUser({ id: OWNER.id, name: "owner" });
	return harness;
}

const listedServiceAccounts = z.object({
	ok: z.literal(true),
	output: z.object({
		serviceAccounts: z.array(
			z.object({
				id: z.string(),
				name: z.string(),
				plugin: z.string().nullable(),
			}),
		),
	}),
});

async function pluginServiceAccountOf(
	harness: OperationHarness,
	plugin: string,
): Promise<Actor> {
	const listed = listedServiceAccounts.parse(
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.listServiceAccounts",
			input: { limit: 100, cursor: null },
		}),
	);
	const found = listed.output.serviceAccounts.find(
		(account) => account.plugin === plugin,
	);
	if (found === undefined) throw new Error(`no service account of ${plugin}`);
	return { kind: "service_account", id: actorId(found.id) };
}

async function runCronJobsOnce(harness: OperationHarness): Promise<void> {
	await harness.runJobs();
	clocks.get(harness)?.advanceBy(ONE_MINUTE_MS);
	await harness.runJobs();
}

function digestsIn(harness: OperationHarness, workspace: string) {
	return harness.call({
		actor: OWNER,
		workspace,
		operation: "acme/digests.countDigests",
		input: {},
	});
}

function instanceAuditOf(harness: OperationHarness): Promise<OperationResult> {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.listInstanceAuditEntries",
		input: { limit: 100, cursor: null },
	});
}

describe("plugin service accounts", () => {
	test("gives every active plugin a service account that the instance admin lists", async () => {
		const harness = await start([digests({ workspaces: [] })]);

		const listed = await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.listServiceAccounts",
			input: { limit: 100, cursor: null },
		});

		expect(listed).toMatchObject({
			ok: true,
			output: {
				serviceAccounts: [
					{ name: "acme/digests", plugin: "acme/digests", deactivatedAt: null },
				],
			},
		});
	});

	test("lets a cron job change nothing in a workspace where its plugin service account has no role", async () => {
		const targets: DigestTargets = { workspaces: [] };
		const harness = await start([digests(targets)]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		targets.workspaces.push(workspace);
		const pluginServiceAccount = await pluginServiceAccountOf(
			harness,
			"acme/digests",
		);

		await runCronJobsOnce(harness);

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: pluginServiceAccount,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "denied",
						reason: "workspace_not_found",
					},
				],
			},
		});
	});

	test("lets a cron job change a workspace once the instance admin gives its plugin service account a role there", async () => {
		const targets: DigestTargets = { workspaces: [] };
		const harness = await start([digests(targets)]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		targets.workspaces.push(workspace);
		const pluginServiceAccount = await pluginServiceAccountOf(
			harness,
			"acme/digests",
		);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: pluginServiceAccount, role: "editor" },
		});

		await runCronJobsOnce(harness);

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 1 },
		});
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: pluginServiceAccount,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "succeeded",
					},
					{ actor: ADMIN, operation: "core.grantMembership" },
				],
			},
		});
	});

	test("lets a cron job change nothing more in a workspace once the instance admin revokes the role of its plugin service account, and audits the refusal", async () => {
		const targets: DigestTargets = { workspaces: [] };
		const harness = await start([digests(targets)]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		targets.workspaces.push(workspace);
		const pluginServiceAccount = await pluginServiceAccountOf(
			harness,
			"acme/digests",
		);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: pluginServiceAccount, role: "editor" },
		});
		await runCronJobsOnce(harness);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.revokeMembership",
			input: { actor: pluginServiceAccount },
		});

		await runCronJobsOnce(harness);

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 1 },
		});
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: pluginServiceAccount,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "denied",
						reason: "workspace_not_found",
					},
					{ actor: ADMIN, operation: "core.revokeMembership" },
					{
						actor: pluginServiceAccount,
						operation: "acme/digests.createDigest",
						result: "succeeded",
					},
					{ actor: ADMIN, operation: "core.grantMembership" },
				],
			},
		});
	});

	test("runs an event handler as the plugin service account of its plugin, which the audit names", async () => {
		const harness = await start([digests({ workspaces: [] }), mirror]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		const mirrorServiceAccount = await pluginServiceAccountOf(
			harness,
			"acme/mirror",
		);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: mirrorServiceAccount, role: "editor" },
		});
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.requestDigest",
			input: { title: "weekly" },
		});

		await harness.deliverEvents();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 1 },
		});
		expect(
			await harness.call({
				actor: OWNER,
				workspace,
				operation: "acme/mirror.countMirrored",
				input: {},
			}),
		).toEqual({ ok: true, output: { mirrored: 1 } });
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: mirrorServiceAccount,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "succeeded",
					},
					{ actor: OWNER, operation: "acme/digests.requestDigest" },
					{ actor: ADMIN, operation: "core.grantMembership" },
				],
			},
		});
	});

	test("lets an event handler change nothing in a workspace where its plugin service account has no role, and audits the refusal", async () => {
		const harness = await start([digests({ workspaces: [] }), mirror]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		const mirrorServiceAccount = await pluginServiceAccountOf(
			harness,
			"acme/mirror",
		);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.requestDigest",
			input: { title: "weekly" },
		});

		await harness.deliverEvents();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(
			await harness.call({
				actor: OWNER,
				workspace,
				operation: "acme/mirror.countMirrored",
				input: {},
			}),
		).toEqual({ ok: true, output: { mirrored: 0 } });
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: mirrorServiceAccount,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "denied",
						reason: "workspace_not_found",
					},
					{ actor: OWNER, operation: "acme/digests.requestDigest" },
				],
			},
		});
	});

	test.each([
		[
			"an API token",
			"core.createServiceAccountApiToken",
			{ validDays: 7, operations: null, workspaces: null },
		],
		["a deactivation", "core.deactivateServiceAccount", {}],
	])(
		"refuses %s for a plugin service account and leaves it as it is",
		async (_, operation, input) => {
			const harness = await start([digests({ workspaces: [] })]);
			const pluginServiceAccount = await pluginServiceAccountOf(
				harness,
				"acme/digests",
			);

			const result = await harness.call({
				actor: ADMIN,
				workspace: null,
				operation,
				input: { serviceAccount: pluginServiceAccount.id, ...input },
			});

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "core.plugin_service_account", kind: "rejected" },
			});
			expect(
				await harness.call({
					actor: ADMIN,
					workspace: null,
					operation: "core.listServiceAccountApiTokens",
					input: {
						serviceAccount: pluginServiceAccount.id,
						limit: 10,
						cursor: null,
					},
				}),
			).toMatchObject({ ok: true, output: { apiTokens: [] } });
			expect(
				await harness.call({
					actor: ADMIN,
					workspace: null,
					operation: "core.listServiceAccounts",
					input: { limit: 10, cursor: null },
				}),
			).toMatchObject({
				ok: true,
				output: {
					serviceAccounts: [{ plugin: "acme/digests", deactivatedAt: null }],
				},
			});
		},
	);
});

const deniedAuditRefusal: PluginPackage = {
	packageName: "@workbench/plugin-refusal",
	pluginId: "acme/refusal",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/refusal", capabilities: [DATABASE_CAPABILITY] },
		}),
	loadMigrations: async () => [
		{
			name: "0001_refuse_denied_audit_entries.sql",
			sql: `CREATE FUNCTION refuse_denied_audit_entry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'denied audit entries are refused'; END $$;
CREATE TRIGGER refuse_denied_audit_entry BEFORE INSERT ON core.audit_entries FOR EACH ROW WHEN (NEW.result = 'denied') EXECUTE FUNCTION refuse_denied_audit_entry();`,
		},
	],
};

describe("an attempt whose denials cannot be audited", () => {
	test("still reports the failed job and logs the lost denials", async () => {
		const targets: DigestTargets = { workspaces: [] };
		const harness = await start([digests(targets), deniedAuditRefusal]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		targets.workspaces.push(workspace);

		await runCronJobsOnce(harness);

		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "denials not audited",
				job: "acme/digests.compileDigests",
				error: expect.objectContaining({
					message: expect.stringContaining("denied audit entries are refused"),
				}),
			}),
		);
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "job failed",
				job: "acme/digests.compileDigests",
			}),
		);
	});

	test("still reports the failed delivery and logs the lost denials", async () => {
		const harness = await start([
			digests({ workspaces: [] }),
			mirror,
			deniedAuditRefusal,
		]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.requestDigest",
			input: { title: "weekly" },
		});

		await harness.deliverEvents();

		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "denials not audited",
				subscriber: "acme/mirror",
				error: expect.objectContaining({
					message: expect.stringContaining("denied audit entries are refused"),
				}),
			}),
		);
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "event not delivered",
				subscriber: "acme/mirror",
			}),
		);
	});
});

const EDITOR_ID = "00000000-0000-4000-9000-00000000e001";

const EDITOR: Actor = { kind: "user", id: actorId(EDITOR_ID) };

describe("jobs from an operation", () => {
	test("run as the actor who triggered them, whom the audit names", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});

		await harness.runJobs();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 1 },
		});
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: OWNER,
						apiTokenId: null,
						operation: "acme/digests.createDigest",
						workspace,
						result: "succeeded",
					},
					{ actor: OWNER, operation: "acme/digests.scheduleDigest" },
				],
			},
		});
	});

	test("fail without retry once the right of the operation was taken from the actor who triggered them", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "editor" },
		]);
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.revokeMembership",
			input: { actor: EDITOR },
		});
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "viewer" },
		});

		await harness.runJobs();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(
			harness.logEntries.filter(
				(entry) =>
					entry.message === "job failed" ||
					entry.message === "job dead-lettered",
			),
		).toEqual([
			expect.objectContaining({
				level: "error",
				message: "job dead-lettered",
				job: "acme/digests.compileDigest",
				attempt: 1,
				reason: "access_denied",
				code: "missing_right",
			}),
		]);
	});

	test("fail without retry once the service account that triggered them is deactivated", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const created = z
			.object({ ok: z.literal(true), output: z.object({ id: z.string() }) })
			.parse(
				await harness.call({
					actor: ADMIN,
					workspace: null,
					operation: "core.createServiceAccount",
					input: { name: "agent" },
				}),
			);
		const agent: Actor = {
			kind: "service_account",
			id: actorId(created.output.id),
		};
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: agent, role: "editor" },
		]);
		await harness.call({
			actor: agent,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.deactivateServiceAccount",
			input: { serviceAccount: agent.id },
		});

		await harness.runJobs();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(
			harness.logEntries.filter(
				(entry) =>
					entry.message === "job failed" ||
					entry.message === "job dead-lettered",
			),
		).toEqual([
			expect.objectContaining({
				message: "job dead-lettered",
				reason: "access_denied",
				code: "deactivated_service_account",
			}),
		]);
	});
	test("fail without retry once the user that triggered them is deleted, like a deactivated one", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "editor" },
		]);
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.deactivateUser",
			input: { user: EDITOR_ID },
		});
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.deleteUser",
			input: { user: EDITOR_ID },
		});

		await harness.runJobs();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(jobOutcomesIn(harness)).toEqual([
			expect.objectContaining({
				message: "job dead-lettered",
				reason: "access_denied",
				code: "deactivated_user",
			}),
		]);
	});

	test("fail without retry once the user that triggered them is deactivated, and audit the refusal", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "editor" },
		]);
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.deactivateUser",
			input: { user: EDITOR_ID },
		});

		await harness.runJobs();

		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
		expect(jobOutcomesIn(harness)).toEqual([
			expect.objectContaining({
				message: "job dead-lettered",
				reason: "access_denied",
				code: "deactivated_user",
			}),
		]);
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: EDITOR,
						operation: "acme/digests.scheduleDigest",
						workspace,
						result: "denied",
						reason: "deactivated_user",
					},
					{ actor: ADMIN, operation: "core.deactivateUser" },
					{ actor: EDITOR, operation: "acme/digests.scheduleDigest" },
				],
			},
		});
	});
});

describe("the check before an attempt of a job from an operation", () => {
	test("audits a refusal as denied, naming the triggering actor and the operation, once a minute", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "viewer" },
		]);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "editor" },
		});
		for (const title of ["monthly", "yearly"])
			await harness.call({
				actor: EDITOR,
				workspace,
				operation: "acme/digests.scheduleDigest",
				input: { title },
			});
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "viewer" },
		});

		await harness.runJobs();

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: EDITOR,
						apiTokenId: null,
						operation: "acme/digests.scheduleDigest",
						workspace,
						result: "denied",
						reason: "missing_right",
					},
					{ actor: ADMIN, operation: "core.grantMembership" },
					{ actor: EDITOR, operation: "acme/digests.scheduleDigest" },
					{ actor: EDITOR, operation: "acme/digests.scheduleDigest" },
					{ actor: ADMIN, operation: "core.grantMembership" },
				],
			},
		});
	});

	test("audits a further refusal once the minute of the last one has passed", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "editor" },
		]);
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "viewer" },
		});
		await harness.runJobs();
		clocks.get(harness)?.advanceBy(ONE_MINUTE_MS);
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "editor" },
		});
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "yearly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: EDITOR, role: "viewer" },
		});

		await harness.runJobs();

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: EDITOR,
						operation: "acme/digests.scheduleDigest",
						result: "denied",
						reason: "missing_right",
					},
					{ actor: ADMIN, operation: "core.grantMembership" },
					{ actor: EDITOR, operation: "acme/digests.scheduleDigest" },
					{ actor: ADMIN, operation: "core.grantMembership" },
					{
						actor: EDITOR,
						operation: "acme/digests.scheduleDigest",
						result: "denied",
						reason: "missing_right",
					},
					{ actor: ADMIN, operation: "core.grantMembership" },
					{ actor: EDITOR, operation: "acme/digests.scheduleDigest" },
				],
			},
		});
	});

	test("audits a deactivated service account that triggered the job as denied", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const created = z
			.object({ ok: z.literal(true), output: z.object({ id: z.string() }) })
			.parse(
				await harness.call({
					actor: ADMIN,
					workspace: null,
					operation: "core.createServiceAccount",
					input: { name: "agent" },
				}),
			);
		const agent: Actor = {
			kind: "service_account",
			id: actorId(created.output.id),
		};
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: agent, role: "editor" },
		]);
		await harness.call({
			actor: agent,
			workspace,
			operation: "acme/digests.scheduleDigest",
			input: { title: "monthly" },
		});
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.deactivateServiceAccount",
			input: { serviceAccount: agent.id },
		});

		await harness.runJobs();

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: agent,
						apiTokenId: null,
						operation: "acme/digests.scheduleDigest",
						workspace,
						result: "denied",
						reason: "deactivated_service_account",
					},
					{ actor: ADMIN, operation: "core.deactivateServiceAccount" },
					{ actor: agent, operation: "acme/digests.scheduleDigest" },
					{ actor: ADMIN, operation: "core.createServiceAccount" },
				],
			},
		});
	});
});

function jobOutcomesIn(harness: OperationHarness) {
	return harness.logEntries.filter(
		(entry) =>
			entry.message === "job failed" || entry.message === "job dead-lettered",
	);
}

describe("a job whose invoked operation fails", () => {
	test.each([
		[
			"invalid input",
			"acme/digests.createDigest",
			"invalid_input",
			"invalid_input",
		],
		[
			"an unknown operation",
			"acme/digests.missing",
			"unknown_operation",
			"not_found",
		],
		[
			"a conflict",
			"acme/digests.refuseDigest",
			"acme/digests.digest_taken",
			"conflict",
		],
	])(
		"is dead-lettered without retry after %s",
		async (_, operation, code, kind) => {
			const harness = await start([digests({ workspaces: [] })]);
			const workspace = await harness.createWorkspace("Team", [
				{ actor: OWNER, role: "owner" },
			]);
			await harness.call({
				actor: OWNER,
				workspace,
				operation: "acme/digests.askInvocation",
				input: { operation, workspace, input: {} },
			});

			await harness.runJobs();

			expect(jobOutcomesIn(harness)).toEqual([
				expect.objectContaining({
					message: "job dead-lettered",
					job: "acme/digests.invokeAsked",
					attempt: 1,
					reason: "invoked_operation_failed",
					operation,
					code,
					kind,
				}),
			]);
		},
	);

	test("is retried while the triggering actor has no membership in the workspace of the call", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		const foreign = await harness.createWorkspace("Elsewhere", []);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.askInvocation",
			input: {
				operation: "acme/digests.createDigest",
				workspace: foreign,
				input: { title: "monthly" },
			},
		});

		await harness.runJobs();

		expect(jobOutcomesIn(harness)).toEqual([
			expect.objectContaining({
				message: "job failed",
				attempt: 1,
				reason: "invoked_operation_failed",
				operation: "acme/digests.createDigest",
				code: "workspace_not_found",
				kind: "not_found",
				retryInMs: expect.any(Number),
			}),
		]);
	});

	test("is retried while the triggering actor lacks the right of the call", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		await harness.createUser({ id: EDITOR_ID, name: "editor" });
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
			{ actor: EDITOR, role: "editor" },
		]);
		await harness.call({
			actor: EDITOR,
			workspace,
			operation: "acme/digests.askInvocation",
			input: { operation: "acme/digests.countDigests", workspace, input: {} },
		});

		await harness.runJobs();

		expect(jobOutcomesIn(harness)).toEqual([
			expect.objectContaining({
				message: "job failed",
				attempt: 1,
				reason: "invoked_operation_failed",
				operation: "acme/digests.countDigests",
				code: "missing_right",
				kind: "forbidden",
				retryInMs: expect.any(Number),
			}),
		]);
	});
});

describe("a job that invokes an operation by its contract", () => {
	test("gets the output of the operation as the contract types it", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.scheduleTitling",
			input: { contract: "current" },
		});

		await harness.runJobs();

		const titled =
			await harness.sql`SELECT id::text = title AS is_titled_after_id FROM plugin_acme__digests.digests`;
		expect(titled).toEqual([{ is_titled_after_id: true }]);
		expect(jobOutcomesIn(harness)).toEqual([]);
	});

	test("fails, and keeps nothing the operation wrote, once the output does not match the output schema of the contract", async () => {
		const harness = await start([digests({ workspaces: [] })]);
		const workspace = await harness.createWorkspace("Team", [
			{ actor: OWNER, role: "owner" },
		]);
		await harness.call({
			actor: OWNER,
			workspace,
			operation: "acme/digests.scheduleTitling",
			input: { contract: "outdated" },
		});

		await harness.runJobs();

		expect(jobOutcomesIn(harness)).toEqual([
			expect.objectContaining({
				message: "job failed",
				job: "acme/digests.titleDigestAfterItsOutdatedId",
				attempt: 1,
				reason: "run_threw",
				error: expect.objectContaining({
					name: "UnexpectedOperationOutputError",
					message: expect.stringContaining(
						'the output of the operation "acme/digests.createDigest" does not match the output schema of the contract',
					),
				}),
			}),
		]);
		expect(await digestsIn(harness, workspace)).toEqual({
			ok: true,
			output: { digests: 0 },
		});
	});
});

function ascendingIdsAfter(last: number): () => string {
	let issued = last;
	return () => {
		issued += 1;
		return `00000000-0000-4000-9000-${String(issued).padStart(12, "0")}`;
	};
}

describe("providing plugin service accounts", () => {
	test("keeps the service account a plugin already has when the instance starts again", async () => {
		const database = await createFreshDatabase();
		try {
			await migrateCoreSchema(
				{
					databaseUrl: new Secret(database.url),
					connectionTimeoutMs: 10_000,
					statementTimeoutMs: 60_000,
					logger: recordingLogger().logger,
				},
				CORE_MIGRATIONS_DIRECTORY,
				new AbortController().signal,
			);
			const now = () => new Date("2026-11-26T08:00:00.000Z");
			await providePluginServiceAccounts(database.sql, ["acme/digests"], {
				now,
				newId: () => "00000000-0000-4000-9000-000000000001",
			});

			await providePluginServiceAccounts(
				database.sql,
				["acme/digests", "acme/mirror"],
				{
					now,
					newId: ascendingIdsAfter(100),
				},
			);

			expect(
				await database.sql`SELECT id, name, plugin FROM core.service_accounts ORDER BY plugin`,
			).toEqual([
				{
					id: "00000000-0000-4000-9000-000000000001",
					name: "acme/digests",
					plugin: "acme/digests",
				},
				{
					id: expect.stringMatching(/^00000000-0000-4000-9000-0000000001\d\d$/),
					name: "acme/mirror",
					plugin: "acme/mirror",
				},
			]);
		} finally {
			await database.drop();
		}
	});
});

const QUEUED_AT = new Date("2026-11-26T08:00:00.000Z");

function migrationRunnerOf(database: FreshDatabase): MigrationRunner {
	return {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 10_000,
		statementTimeoutMs: 60_000,
		logger: recordingLogger().logger,
	};
}

async function migrateCoreSchemaBefore(
	database: FreshDatabase,
	migration: string,
): Promise<void> {
	const migrations = await readMigrations(CORE_MIGRATIONS_DIRECTORY);
	await migrateSchemas(
		migrationRunnerOf(database),
		[
			{
				schema: CORE_SCHEMA,
				migrations: migrations.filter(({ name }) => name < migration),
			},
		],
		NOT_STOPPED,
	);
}

function jobQueueOf(database: FreshDatabase, plugins: RunningPlugins) {
	const { logger } = recordingLogger();
	const sources = {
		sql: database.sql,
		now: () => QUEUED_AT,
		newId: () => crypto.randomUUID(),
		random: () => 0.5,
		logger,
	};
	const pipeline = createOperationPipeline({
		...sources,
		registry: plugins.operations,
		settings: plugins.settings,
		services: plugins.services,
		contributions: plugins.contributions,
		events: plugins.events,
		newAuditEntryId: () => crypto.randomUUID(),
		newEventId: () => crypto.randomUUID(),
		eventsCommitted: () => {},
		jobs: plugins.jobs,
		newJobId: () => crypto.randomUUID(),
		jobsCommitted: () => {},
		restartRequested: () => {},
		newApiToken: () => new Secret("wbt_unused-token"),
		newInvitationToken: () => new Secret("wbi_unused-token"),
		secretsKey: testSecretsKey(),
		sources: OFFLINE_SOURCES,
		execTimer: setSystemTimer,
		isInstanceAdmin: () => false,
		presenceIn: () => [],
	});
	return createJobQueue({
		...sources,
		cancellation: database.cancellation,
		share: EVERY_JOB,
		jobs: plugins.jobs,
		hasCoreSchema: () => true,
		newJobId: () => crypto.randomUUID(),
		runTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline,
	});
}

describe("a job queued before migration 0044", () => {
	test("runs as the plugin service account of its plugin, which the audit names", async () => {
		const database = await createFreshDatabase();
		cleanups.push(() => database.drop());
		await migrateCoreSchemaBefore(
			database,
			"0044_name_triggering_actor_of_jobs.sql",
		);
		const workspace = workspaceId("00000000-0000-4000-8000-00000000aaaa");
		await createWorkspace(database.sql, {
			id: workspace,
			name: "Team",
			createdAt: QUEUED_AT,
		});
		await database.sql`
			INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at)
			VALUES ('00000000-0000-4000-b000-000000000001', 'acme/digests.compileDigest', '{"title":"monthly"}'::jsonb, ${workspace}, ${QUEUED_AT}, ${QUEUED_AT})`;
		await migrateCoreSchema(
			migrationRunnerOf(database),
			CORE_MIGRATIONS_DIRECTORY,
			NOT_STOPPED,
		);
		const plugins = await startInstancePlugins({
			sql: database.sql,
			runner: migrationRunnerOf(database),
			packages: [digests({ workspaces: [] })],
			now: () => QUEUED_AT,
			newId: () => "00000000-0000-4000-9000-000000000001",
			logger: recordingLogger().logger,
		});
		cleanups.push(async () => {
			await plugins.deactivate();
		});
		const pluginServiceAccount: Actor = {
			kind: "service_account",
			id: actorId("00000000-0000-4000-9000-000000000001"),
		};
		await grantMembership(database.sql, {
			workspace,
			actor: pluginServiceAccount,
			role: roleName("editor"),
			createdAt: QUEUED_AT,
		});

		await jobQueueOf(database, plugins).runDue(NOT_STOPPED);

		expect({
			digests:
				await database.sql`SELECT title FROM plugin_acme__digests.digests`,
			audit:
				await database.sql`SELECT actor_kind, actor_id, operation, workspace_id, result FROM core.audit_entries`,
		}).toEqual({
			digests: [{ title: "monthly" }],
			audit: [
				{
					actor_kind: "service_account",
					actor_id: pluginServiceAccount.id,
					operation: "acme/digests.createDigest",
					workspace_id: workspace,
					result: "succeeded",
				},
			],
		});
	});
});

describe("a job whose triggering user id is no user id at all", () => {
	test("fails without retry and is audited as denied with deactivated_user", async () => {
		const database = await createFreshDatabase();
		cleanups.push(() => database.drop());
		await migrateCoreSchema(
			migrationRunnerOf(database),
			CORE_MIGRATIONS_DIRECTORY,
			NOT_STOPPED,
		);
		const plugins = await startInstancePlugins({
			sql: database.sql,
			runner: migrationRunnerOf(database),
			packages: [digests({ workspaces: [] })],
			now: () => QUEUED_AT,
			newId: () => "00000000-0000-4000-9000-000000000001",
			logger: recordingLogger().logger,
		});
		cleanups.push(async () => {
			await plugins.deactivate();
		});
		const workspace = workspaceId("00000000-0000-4000-8000-00000000aaaa");
		await createWorkspace(database.sql, {
			id: workspace,
			name: "Team",
			createdAt: QUEUED_AT,
		});
		await database.sql`
			INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at)
			VALUES (${workspace}, 'user', 'nobody', 'editor', ${QUEUED_AT})`;
		await database.sql`
			INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at, actor_kind, actor_id, operation)
			VALUES ('00000000-0000-4000-b000-000000000001', 'acme/digests.compileDigest', '{"title":"monthly"}'::jsonb, ${workspace}, ${QUEUED_AT}, ${QUEUED_AT}, 'user', 'nobody', 'acme/digests.scheduleDigest')`;

		await jobQueueOf(database, plugins).runDue(NOT_STOPPED);

		expect({
			digests:
				await database.sql`SELECT title FROM plugin_acme__digests.digests`,
			jobs: await database.sql`SELECT state, attempts, failure_reason FROM core.jobs WHERE name = 'acme/digests.compileDigest'`,
			audit:
				await database.sql`SELECT actor_kind, actor_id, operation, workspace_id, result, reason FROM core.audit_entries`,
		}).toEqual({
			digests: [],
			jobs: [{ state: "dead", attempts: 1, failure_reason: "access_denied" }],
			audit: [
				{
					actor_kind: "user",
					actor_id: "nobody",
					operation: "acme/digests.scheduleDigest",
					workspace_id: workspace,
					result: "denied",
					reason: "deactivated_user",
				},
			],
		});
	});
});
