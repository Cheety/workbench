import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	type CronJobDefinition,
	DATABASE_CAPABILITY,
	type DueCronJob,
	defineCronJob,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	defineOperationContract,
	definePlugin,
	type EnqueuedJob,
	eventSubscriptionCapability,
	InvokedOperationFailedError,
	type JobDefinition,
	type OperationInvoker,
	type WorkspaceId,
	workspaceId,
} from "@workbench/sdk";
import { SQL } from "bun";
import { z } from "zod";
import { collabReaderOf } from "./collab-documents.ts";
import { Secret } from "./config.ts";
import { createEventDelivery } from "./event-outbox.ts";
import { type SetTimer, setSystemTimer } from "./hook-timeout.ts";
import { composeInstance } from "./instance-composition.ts";
import { createJobQueue } from "./job-queue.ts";
import { grantMembership } from "./memberships.ts";
import type { OperationResult } from "./operation-call.ts";
import { createOperationPipeline } from "./operation-pipeline.ts";
import { pluginOwner } from "./owner.ts";
import { getPluginServiceAccount } from "./plugin-service-accounts.ts";
import { roleName } from "./role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	OFFLINE_SOURCE_FETCH,
	OFFLINE_SOURCES,
} from "./testing/fake-source.ts";
import { startInstancePlugins } from "./testing/instance-plugins.ts";
import {
	type OperationHarness,
	type OperationHarnessOptions,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { createFreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { EVERY_JOB } from "./worker-jobs.ts";
import { createWorkspace } from "./workspaces.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

type DeliverInvoice = JobDefinition<{ invoiceId: string }>;

type DeliverInvoiceJob = EnqueuedJob<{ invoiceId: string }>;

function deliveringInvoices(run: DeliverInvoice["run"]): DeliverInvoice {
	return defineJob({
		name: "deliverInvoice",
		payload: z.object({ invoiceId: z.string() }),
		maxAttempts: 3,
		run,
	});
}

const deliverInvoiceOfAnyPayload = defineJob({
	name: "deliverInvoice",
	payload: z.unknown(),
	maxAttempts: 3,
	run: async () => {},
});

const remindOfInvoice = defineJob({
	name: "remindOfInvoice",
	payload: z.object({ invoiceId: z.string() }),
	maxAttempts: 3,
	run: async () => {},
});

const listDelivered = defineOperation({
	name: "listDelivered",
	kind: "query",
	target: "workspace",
	right: "acme/billing.invoice.read",
	input: z.object({}),
	output: z.object({ invoiceIds: z.array(z.string()) }),
	execute: async (_input, ctx) => {
		const rows =
			await ctx.sql`SELECT invoice_id FROM delivered_invoices ORDER BY invoice_id`;
		return {
			invoiceIds: z
				.array(z.object({ invoice_id: z.string() }))
				.parse(rows)
				.map((row) => row.invoice_id),
		};
	},
});

function billing(deliverInvoice: DeliverInvoice): PluginPackage {
	const sendInvoice = defineOperation({
		name: "sendInvoice",
		kind: "mutation",
		target: "workspace",
		right: "acme/billing.invoice.send",
		input: z.object({ amount: z.number().int() }),
		output: z.object({ id: z.string() }),
		execute: async ({ amount }, ctx) => {
			const id = ctx.newId();
			await ctx.sql`INSERT INTO invoices (id, amount) VALUES (${id}, ${amount})`;
			await ctx.enqueue(deliverInvoice, { invoiceId: id });
			if (amount < 0) throw new Error("an invoice needs a positive amount");
			return { id };
		},
	});
	const draftInvoice = defineOperation({
		...sendInvoice,
		name: "draftInvoice",
		execute: async ({ amount }, ctx) => {
			const id = ctx.newId();
			await ctx.sql`INSERT INTO invoices (id, amount) VALUES (${id}, ${amount})`;
			return { id };
		},
	});
	const sendInvoiceWithUndeclaredJob = defineOperation({
		...sendInvoice,
		name: "sendInvoiceWithUndeclaredJob",
		execute: async (_input, ctx) => {
			const id = ctx.newId();
			await ctx.sql`INSERT INTO invoices (id, amount) VALUES (${id}, 5)`;
			await ctx.enqueue(remindOfInvoice, { invoiceId: id });
			return { id };
		},
	});
	const sendInvoiceWithMalformedJob = defineOperation({
		...sendInvoice,
		name: "sendInvoiceWithMalformedJob",
		execute: async (_input, ctx) => {
			const id = ctx.newId();
			await ctx.sql`INSERT INTO invoices (id, amount) VALUES (${id}, 5)`;
			await ctx.enqueue(deliverInvoiceOfAnyPayload, { invoiceId: 7 });
			return { id };
		},
	});
	const countInvoices = defineOperation({
		name: "countInvoices",
		kind: "query",
		target: "workspace",
		right: "acme/billing.invoice.read",
		input: z.object({}),
		output: z.object({ invoices: z.number() }),
		execute: async (_input, ctx) => {
			const [row] =
				await ctx.sql`SELECT count(*)::int AS invoices FROM invoices`;
			return z.object({ invoices: z.number() }).parse(row);
		},
	});
	const countInvoicesAndRemind = defineOperation({
		...countInvoices,
		name: "countInvoicesAndRemind",
		execute: async (_input, ctx) => {
			await ctx.enqueue(deliverInvoice, { invoiceId: ctx.newId() });
			return { invoices: 0 };
		},
	});
	return {
		packageName: "@workbench/plugin-billing",
		pluginId: "acme/billing",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name: "acme/billing", capabilities: [DATABASE_CAPABILITY] },
				rights: [
					{ name: "acme/billing.invoice.read", defaultRoles: ["owner"] },
					{ name: "acme/billing.invoice.send", defaultRoles: ["owner"] },
				],
				operations: [
					sendInvoice,
					draftInvoice,
					sendInvoiceWithUndeclaredJob,
					sendInvoiceWithMalformedJob,
					countInvoices,
					countInvoicesAndRemind,
					listDelivered,
				],
				jobs: [deliverInvoice],
			}),
		loadMigrations: async () => [
			{
				name: "0001_create_invoices.sql",
				sql: `
					CREATE TABLE invoices (id uuid PRIMARY KEY, amount integer NOT NULL);
					CREATE TABLE delivered_invoices (invoice_id uuid PRIMARY KEY);
				`,
			},
		],
	};
}

function reports(run: CronJobDefinition["run"]): PluginPackage {
	return {
		packageName: "@workbench/plugin-reports",
		pluginId: "acme/reports",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name: "acme/reports" },
				cronJobs: [
					defineCronJob({
						name: "sendDigest",
						schedule: "*/5 * * * *",
						maxAttempts: 3,
						run,
					}),
				],
			}),
	};
}

function recordingDigests() {
	const run: DueCronJob[] = [];
	const plugin = reports(async (job) => {
		run.push(job);
	});
	return { plugin, run };
}

const ONE_MINUTE_MS = 60_000;

function recordingDeliveries() {
	const run: DeliverInvoiceJob[] = [];
	const plugin = billing(
		deliveringInvoices(async (job) => {
			run.push(job);
		}),
	);
	return { plugin, run };
}

function adjustableClock(start: string) {
	let current = new Date(start);
	return {
		now: () => current,
		advanceBy: (ms: number) => {
			current = new Date(current.getTime() + ms);
		},
	};
}

const ONE_HOUR_MS = 3_600_000;

function jobFailures(harness: OperationHarness) {
	return harness.logEntries.filter((entry) => entry.message === "job failed");
}

function deadLetters(harness: OperationHarness) {
	return harness.logEntries.filter(
		(entry) => entry.message === "job dead-lettered",
	);
}

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function start(
	plugins: readonly PluginPackage[],
	options: Omit<OperationHarnessOptions, "plugins"> = {},
): Promise<OperationHarness> {
	const harness = await startOperationHarness({ ...options, plugins });
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

function sendingInvoice(workspace: string, amount: number) {
	return calling(workspace, "acme/billing.sendInvoice", { amount });
}

function calling(workspace: string, operation: string, input: unknown) {
	return { actor: ALICE, workspace, operation, input };
}

const sentInvoice = z.object({
	ok: z.literal(true),
	output: z.object({ id: z.string() }),
});

function invoiceIdOf(sent: OperationResult): string {
	return sentInvoice.parse(sent).output.id;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const NOT_STOPPED = new AbortController().signal;

const WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000aaaa");

function nonFiringPollTimer() {
	let pendingPolls = 0;
	let pollRearmed: (() => void) | undefined;
	let bothIdle: (() => void) | undefined;
	const setTimer: SetTimer = (_expire, delayMs) => {
		if (delayMs !== 1_000) return () => {};
		pendingPolls += 1;
		const notifyRearmed = pollRearmed;
		pollRearmed = undefined;
		notifyRearmed?.();
		if (pendingPolls === 2) {
			const notifyIdle = bothIdle;
			bothIdle = undefined;
			notifyIdle?.();
		}
		let isPending = true;
		return () => {
			if (!isPending) return;
			isPending = false;
			pendingPolls -= 1;
		};
	};
	return {
		setTimer,
		waitUntilIdleIfWoken: async () => {
			if (pendingPolls > 0) return;
			const rearmed = Promise.withResolvers<void>();
			pollRearmed = rearmed.resolve;
			await rearmed.promise;
		},
		settled: async () => {
			if (pendingPolls === 2) return;
			const idle = Promise.withResolvers<void>();
			bothIdle = idle.resolve;
			await idle.promise;
		},
	};
}

function ascendingIds(): () => string {
	let issued = 0;
	return () => {
		issued += 1;
		return `00000000-0000-4000-8000-${issued.toString(16).padStart(12, "0")}`;
	};
}

function recordingAwaitableDeliveries() {
	const run: DeliverInvoiceJob[] = [];
	const awaited = new Map<string, () => void>();
	const plugin = billing(
		deliveringInvoices(async (job) => {
			run.push(job);
			awaited.get(job.payload.invoiceId)?.();
		}),
	);
	const ranFor = (invoiceId: string): Promise<void> => {
		if (run.some((job) => job.payload.invoiceId === invoiceId)) {
			return Promise.resolve();
		}
		const arrival = Promise.withResolvers<void>();
		awaited.set(invoiceId, arrival.resolve);
		return arrival.promise;
	};
	return { plugin, run, ranFor };
}

const orderPlaced = defineEvent({
	plugin: "acme/orders",
	name: "OrderPlaced",
	version: 1,
	payload: z.object({ amount: z.number().int() }),
});

const sendInvoiceContract = defineOperationContract("acme/billing", {
	name: "sendInvoice",
	input: z.object({ amount: z.number().int() }),
	output: z.object({ id: z.string() }),
});

function recordingOrders(afterInvoking: () => Promise<void>) {
	const sentInvoiceIds: string[] = [];
	const placeOrder = defineOperation({
		name: "placeOrder",
		kind: "mutation",
		target: "workspace",
		right: "acme/orders.order.place",
		input: z.object({ amount: z.number().int() }),
		output: z.object({}),
		execute: async ({ amount }, ctx) => {
			await ctx.publish(orderPlaced, { amount });
			return {};
		},
	});
	const plugin: PluginPackage = {
		packageName: "@workbench/plugin-orders",
		pluginId: "acme/orders",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/orders",
					capabilities: [eventSubscriptionCapability(orderPlaced)],
				},
				rights: [{ name: "acme/orders.order.place", defaultRoles: ["owner"] }],
				operations: [placeOrder],
				events: [orderPlaced],
				subscriptions: [
					defineEventSubscription({
						event: orderPlaced,
						handle: async (event, ctx) => {
							const sent = await ctx.invoke(sendInvoiceContract, {
								workspace: event.workspace,
								input: { amount: event.payload.amount },
							});
							sentInvoiceIds.push(sent.id);
							await afterInvoking();
						},
					}),
				],
			}),
	};
	return { plugin, sentInvoiceIds };
}

async function startBillingComposedAsInstance() {
	const clock = adjustableClock("2026-11-27T09:00:00.000Z");
	const newId = ascendingIds();
	const { logger } = recordingLogger(clock.now);
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	const runner: MigrationRunner = {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 10_000,
		statementTimeoutMs: 60_000,
		logger,
	};
	await migrateCoreSchema(runner, CORE_MIGRATIONS_DIRECTORY, NOT_STOPPED);
	const deliveries = recordingAwaitableDeliveries();
	const pollTimer = nonFiringPollTimer();
	const orders = recordingOrders(pollTimer.waitUntilIdleIfWoken);
	const plugins = await startInstancePlugins({
		sql: database.sql,
		runner,
		packages: [deliveries.plugin, orders.plugin],
		now: clock.now,
		newId,
		logger,
	});
	cleanups.push(async () => {
		await plugins.deactivate();
	});
	const now = clock.now();
	await createWorkspace(database.sql, {
		id: WORKSPACE,
		name: "Alpha",
		createdAt: now,
	});
	await database.sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${ALICE.id}, 'alice', NULL, ${now})`;
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: ALICE,
		role: roleName("owner"),
		createdAt: now,
	});
	const ordersServiceAccount = await getPluginServiceAccount(
		database.sql,
		pluginOwner("acme/orders"),
	);
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: ordersServiceAccount,
		role: roleName("owner"),
		createdAt: now,
	});
	const pool = new SQL(database.url, { max: 2 });
	cleanups.push(() => pool.close());
	const composed = await composeInstance({
		sql: pool,
		cancellation: database.cancellation,
		instance: {
			operations: plugins.operations,
			settings: plugins.settings,
			services: plugins.services,
			contributions: plugins.contributions,
			events: plugins.events,
			jobs: plugins.jobs,
			hasCoreSchema: () => true,
			activePlugins: () => plugins.active,
		},
		config: {
			pluginHookTimeoutMs: 10_000,
			pluginArtifactMaxBytes: 32 * 1024 * 1024,
			instanceAdmins: [],
			oidc: null,
			secretsKey: testSecretsKey(),
			jobShare: EVERY_JOB,
		},
		now: clock.now,
		newId,
		random: () => 0.5,
		randomBytes: (length) => new Uint8Array(length),
		oidcFetch: () => Promise.reject(new Error("no OIDC provider configured")),
		sourceFetch: OFFLINE_SOURCE_FETCH,
		pluginClients: new Map(),
		setTimer: pollTimer.setTimer,
		restartRequested: () => {},
		logger,
	});
	cleanups.push(async () => {
		await composed.eventDelivery.stop();
		await composed.jobQueue.stop();
	});
	return {
		call: (operation: string, amount: number) =>
			composed.api.pipeline.invoke({
				operation,
				actor: ALICE,
				apiToken: null,
				idempotencyKey: null,
				workspace: WORKSPACE,
				input: { amount },
				correlationId: "request-1",
			}),
		run: deliveries.run,
		ranFor: deliveries.ranFor,
		sentInvoiceIds: orders.sentInvoiceIds,
		settled: pollTimer.settled,
	};
}

const INVOICE_REQUESTED = defineEvent({
	plugin: "acme/upkeep",
	name: "InvoiceRequested",
	version: 1,
	payload: z.object({}),
});

function upkeep(afterEnqueuing: () => Promise<void>): PluginPackage {
	const requestInvoice = async (
		workspace: WorkspaceId,
		ctx: { readonly invoke: OperationInvoker["invoke"] },
	) => {
		await ctx.invoke(sendInvoiceContract, {
			workspace,
			input: { amount: 5 },
		});
		await afterEnqueuing();
	};
	const requestInvoiceLater = defineJob({
		name: "requestInvoiceLater",
		payload: z.object({}),
		maxAttempts: 3,
		run: (job, ctx) => requestInvoice(job.workspace, ctx),
	});
	const catchFailedInvoice = defineJob({
		name: "catchFailedInvoice",
		payload: z.object({}),
		maxAttempts: 3,
		run: async (job, ctx) => {
			try {
				await ctx.invoke(sendInvoiceContract, {
					workspace: job.workspace,
					input: { amount: -5 },
				});
			} catch (error) {
				if (!(error instanceof InvokedOperationFailedError)) throw error;
			}
		},
	});
	const scheduleInvoice = defineOperation({
		name: "scheduleInvoice",
		kind: "mutation",
		target: "workspace",
		right: "acme/upkeep.invoice.schedule",
		input: z.object({}),
		output: z.object({}),
		execute: async (_input, ctx) => {
			await ctx.enqueue(requestInvoiceLater, {});
			return {};
		},
	});
	const scheduleFailedInvoice = defineOperation({
		...scheduleInvoice,
		name: "scheduleFailedInvoice",
		execute: async (_input, ctx) => {
			await ctx.enqueue(catchFailedInvoice, {});
			return {};
		},
	});
	const announceInvoice = defineOperation({
		...scheduleInvoice,
		name: "announceInvoice",
		execute: async (_input, ctx) => {
			await ctx.publish(INVOICE_REQUESTED, {});
			return {};
		},
	});
	return {
		packageName: "@acme/plugin-upkeep",
		pluginId: "acme/upkeep",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/upkeep",
					capabilities: [eventSubscriptionCapability(INVOICE_REQUESTED)],
				},
				rights: [
					{ name: "acme/upkeep.invoice.schedule", defaultRoles: ["owner"] },
				],
				operations: [scheduleInvoice, scheduleFailedInvoice, announceInvoice],
				events: [INVOICE_REQUESTED],
				jobs: [requestInvoiceLater, catchFailedInvoice],
				subscriptions: [
					defineEventSubscription({
						event: INVOICE_REQUESTED,
						handle: (event, ctx) => requestInvoice(event.workspace, ctx),
					}),
				],
			}),
	};
}

async function startNestedJobCommitChecks(afterEnqueuing: () => Promise<void>) {
	const clock = adjustableClock("2026-11-27T09:00:00.000Z");
	const newId = ascendingIds();
	const { logger } = recordingLogger(clock.now);
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	const runner: MigrationRunner = {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 10_000,
		statementTimeoutMs: 60_000,
		logger,
	};
	await migrateCoreSchema(runner, CORE_MIGRATIONS_DIRECTORY, NOT_STOPPED);
	const deliveries = recordingDeliveries();
	const plugins = await startInstancePlugins({
		sql: database.sql,
		runner,
		packages: [deliveries.plugin, upkeep(afterEnqueuing)],
		now: clock.now,
		newId,
		logger,
	});
	cleanups.push(async () => {
		await plugins.deactivate();
	});
	const now = clock.now();
	await createWorkspace(database.sql, {
		id: WORKSPACE,
		name: "Alpha",
		createdAt: now,
	});
	await database.sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${ALICE.id}, 'alice', NULL, ${now})`;
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: ALICE,
		role: roleName("owner"),
		createdAt: now,
	});
	const upkeepServiceAccount = await getPluginServiceAccount(
		database.sql,
		pluginOwner("acme/upkeep"),
	);
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: upkeepServiceAccount,
		role: roleName("owner"),
		createdAt: now,
	});
	let jobsCommittedCount = 0;
	const pipeline = createOperationPipeline({
		sql: database.sql,
		registry: plugins.operations,
		settings: plugins.settings,
		services: plugins.services,
		contributions: plugins.contributions,
		events: plugins.events,
		now: clock.now,
		newId,
		newAuditEntryId: newId,
		newEventId: newId,
		eventsCommitted: () => {},
		jobs: plugins.jobs,
		newJobId: newId,
		jobsCommitted: () => {
			jobsCommittedCount += 1;
		},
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
	});
	const delivery = createEventDelivery({
		sql: database.sql,
		cancellation: database.cancellation,
		events: plugins.events,
		hasCoreSchema: () => true,
		now: clock.now,
		newId,
		random: () => 0.5,
		handlerTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline,
		collabReader: collabReaderOf,
		logger,
	});
	const jobQueue = createJobQueue({
		sql: database.sql,
		cancellation: database.cancellation,
		jobs: plugins.jobs,
		share: EVERY_JOB,
		hasCoreSchema: () => true,
		now: clock.now,
		newId,
		newJobId: newId,
		random: () => 0.5,
		runTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline,
		logger,
	});
	return {
		call: async (
			operation:
				| "acme/upkeep.scheduleInvoice"
				| "acme/upkeep.scheduleFailedInvoice"
				| "acme/upkeep.announceInvoice",
		) => {
			const result = await pipeline.invoke({
				operation,
				actor: ALICE,
				apiToken: null,
				idempotencyKey: null,
				workspace: WORKSPACE,
				input: {},
				correlationId: "request-1",
			});
			if (!result.ok)
				throw new Error(`call ${operation} failed: ${result.failure.code}`);
		},
		runJobs: () => {
			jobsCommittedCount = 0;
			return jobQueue.runDue(NOT_STOPPED);
		},
		deliverEvents: () => {
			jobsCommittedCount = 0;
			return delivery.deliverDue(NOT_STOPPED);
		},
		jobsCommitted: () => jobsCommittedCount,
	};
}

describe("a job a mutation enqueues", () => {
	test("runs once the mutation is committed, with id, attempt, time, workspace and payload", async () => {
		const deliveries = recordingDeliveries();
		const harness = await start([deliveries.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const sent = await harness.call(sendingInvoice(workspace, 5));
		const runBeforeTheQueueRan = [...deliveries.run];
		await harness.runJobs();

		expect(runBeforeTheQueueRan).toEqual([]);
		expect(deliveries.run).toEqual([
			{
				id: "00000000-0000-4000-b000-000000000001",
				name: "acme/billing.deliverInvoice",
				attempt: 1,
				enqueuedAt: new Date("2026-11-26T08:00:00.000Z"),
				workspace,
				payload: { invoiceId: invoiceIdOf(sent) },
			},
		]);
		expect(harness.logEntries).toContainEqual({
			time: "2026-11-26T08:00:00.000Z",
			level: "debug",
			message: "job completed",
			jobId: "00000000-0000-4000-b000-000000000001",
			job: "acme/billing.deliverInvoice",
			attempt: 1,
		});
	});

	test("never runs when the mutation is rolled back", async () => {
		const deliveries = recordingDeliveries();
		const harness = await start([deliveries.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const sent = await harness.call(sendingInvoice(workspace, -5));
		await harness.runJobs();

		expect(sent).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(deliveries.run).toEqual([]);
	});

	test("runs in a transaction on the schema of its plugin", async () => {
		const harness = await start([
			billing(
				deliveringInvoices(async (job, ctx) => {
					await ctx.sql`INSERT INTO delivered_invoices (invoice_id) VALUES (${job.payload.invoiceId})`;
				}),
			),
		]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const sent = await harness.call(sendingInvoice(workspace, 5));
		await harness.runJobs();

		expect(
			await harness.call(calling(workspace, "acme/billing.listDelivered", {})),
		).toEqual({
			ok: true,
			output: { invoiceIds: [invoiceIdOf(sent)] },
		});
	});

	test("runs once, however often the due jobs are run", async () => {
		const deliveries = recordingDeliveries();
		const harness = await start([deliveries.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		await harness.call(sendingInvoice(workspace, 5));
		await harness.call(sendingInvoice(workspace, 6));
		await harness.runJobs();
		await harness.runJobs();

		expect(deliveries.run.map((job) => job.id).sort()).toEqual([
			"00000000-0000-4000-b000-000000000001",
			"00000000-0000-4000-b000-000000000002",
		]);
	});
});

describe("a job that fails", () => {
	test("is run again with the same id after a wait that grows with each attempt, and tells the operator why it failed", async () => {
		const clock = adjustableClock("2026-11-27T09:00:00.000Z");
		const attempts: number[] = [];
		const harness = await start(
			[
				billing(
					deliveringInvoices(async (job) => {
						attempts.push(job.attempt);
						if (job.attempt <= 2) throw new Error("the mail server is down");
					}),
				),
			],
			{ now: clock.now },
		);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		await harness.call(sendingInvoice(workspace, 5));

		await harness.runJobs();
		clock.advanceBy(2_499);
		await harness.runJobs();
		const attemptsBeforeTheFirstRetryIsDue = [...attempts];
		clock.advanceBy(1);
		await harness.runJobs();
		clock.advanceBy(4_999);
		await harness.runJobs();
		const attemptsBeforeTheSecondRetryIsDue = [...attempts];
		clock.advanceBy(1);
		await harness.runJobs();

		const job = "00000000-0000-4000-b000-000000000001";
		expect(attemptsBeforeTheFirstRetryIsDue).toEqual([1]);
		expect(attemptsBeforeTheSecondRetryIsDue).toEqual([1, 2]);
		expect(attempts).toEqual([1, 2, 3]);
		expect(jobFailures(harness)).toEqual([
			{
				time: "2026-11-27T09:00:00.000Z",
				level: "error",
				message: "job failed",
				jobId: job,
				job: "acme/billing.deliverInvoice",
				attempt: 1,
				reason: "run_threw",
				error: expect.objectContaining({
					name: "Error",
					message: "the mail server is down",
				}),
				retryInMs: 2500,
			},
			expect.objectContaining({ jobId: job, attempt: 2, retryInMs: 5000 }),
		]);
		expect(deadLetters(harness)).toEqual([]);
	});

	test("is dead-lettered after its last attempt, with a log entry, and never runs again", async () => {
		const clock = adjustableClock("2026-11-27T09:00:00.000Z");
		const attempts: number[] = [];
		const harness = await start(
			[
				billing(
					deliveringInvoices(async (job) => {
						attempts.push(job.attempt);
						throw new Error("the address does not exist");
					}),
				),
			],
			{ now: clock.now },
		);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		await harness.call(sendingInvoice(workspace, 5));

		await harness.runJobs();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.runJobs();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.runJobs();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.runJobs();

		expect(attempts).toEqual([1, 2, 3]);
		expect(jobFailures(harness).map((entry) => entry.attempt)).toEqual([1, 2]);
		expect(deadLetters(harness)).toEqual([
			{
				time: "2026-11-27T11:00:00.000Z",
				level: "error",
				message: "job dead-lettered",
				jobId: "00000000-0000-4000-b000-000000000001",
				job: "acme/billing.deliverInvoice",
				attempt: 3,
				reason: "run_threw",
				error: expect.objectContaining({
					name: "Error",
					message: "the address does not exist",
				}),
			},
		]);
	});

	test("leaves nothing behind of what the failed run wrote, and does not hold up the other jobs", async () => {
		const clock = adjustableClock("2026-11-27T09:00:00.000Z");
		let failingOnce: string | undefined;
		const harness = await start(
			[
				billing(
					deliveringInvoices(async (job, ctx) => {
						await ctx.sql`INSERT INTO delivered_invoices (invoice_id) VALUES (${job.payload.invoiceId})`;
						if (job.payload.invoiceId === failingOnce && job.attempt === 1)
							throw new Error("the mail server is down");
					}),
				),
			],
			{ now: clock.now },
		);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		failingOnce = invoiceIdOf(await harness.call(sendingInvoice(workspace, 5)));
		const delivered = invoiceIdOf(
			await harness.call(sendingInvoice(workspace, 6)),
		);

		await harness.runJobs();
		const deliveredBeforeTheRetry = await harness.call(
			calling(workspace, "acme/billing.listDelivered", {}),
		);
		clock.advanceBy(ONE_HOUR_MS);
		await harness.runJobs();

		expect(deliveredBeforeTheRetry).toEqual({
			ok: true,
			output: { invoiceIds: [delivered] },
		});
		expect(
			await harness.call(calling(workspace, "acme/billing.listDelivered", {})),
		).toEqual({
			ok: true,
			output: { invoiceIds: [failingOnce, delivered].toSorted() },
		});
	});
});

describe("a cron job", () => {
	test("runs when its schedule falls due and not before, with the time it was due", async () => {
		const clock = adjustableClock("2026-11-27T09:00:30.000Z");
		const digests = recordingDigests();
		const harness = await start([digests.plugin], { now: clock.now });

		await harness.runJobs();
		clock.advanceBy(4 * ONE_MINUTE_MS + 29_999);
		await harness.runJobs();
		const runBeforeItWasDue = [...digests.run];
		clock.advanceBy(1);
		await harness.runJobs();

		expect(runBeforeItWasDue).toEqual([]);
		expect(digests.run).toEqual([
			{
				id: "00000000-0000-4000-b000-000000000001",
				name: "acme/reports.sendDigest",
				attempt: 1,
				dueAt: new Date("2026-11-27T09:05:00.000Z"),
			},
		]);
	});

	test("runs once for each time it falls due, however often the due jobs are run", async () => {
		const clock = adjustableClock("2026-11-27T09:00:30.000Z");
		const digests = recordingDigests();
		const harness = await start([digests.plugin], { now: clock.now });

		await harness.runJobs();
		clock.advanceBy(5 * ONE_MINUTE_MS);
		await harness.runJobs();
		await harness.runJobs();
		clock.advanceBy(5 * ONE_MINUTE_MS);
		await harness.runJobs();
		await harness.runJobs();

		expect(digests.run.map((job) => job.dueAt)).toEqual([
			new Date("2026-11-27T09:05:00.000Z"),
			new Date("2026-11-27T09:10:00.000Z"),
		]);
	});

	test("catches up on the times it fell due since the due jobs were last run", async () => {
		const clock = adjustableClock("2026-11-27T09:00:30.000Z");
		const digests = recordingDigests();
		const harness = await start([digests.plugin], { now: clock.now });

		await harness.runJobs();
		clock.advanceBy(12 * ONE_MINUTE_MS);
		await harness.runJobs();
		await harness.runJobs();

		expect(digests.run.map((job) => job.dueAt)).toEqual([
			new Date("2026-11-27T09:05:00.000Z"),
			new Date("2026-11-27T09:10:00.000Z"),
		]);
	});

	test("is run again like any job when it fails, for the same due time", async () => {
		const clock = adjustableClock("2026-11-27T09:00:30.000Z");
		const attempts: DueCronJob[] = [];
		const harness = await start(
			[
				reports(async (job) => {
					attempts.push(job);
					if (job.attempt === 1) throw new Error("the mail server is down");
				}),
			],
			{ now: clock.now },
		);

		await harness.runJobs();
		clock.advanceBy(4 * ONE_MINUTE_MS + 30_000);
		await harness.runJobs();
		clock.advanceBy(2_500);
		await harness.runJobs();

		const dueAt = new Date("2026-11-27T09:05:00.000Z");
		expect(attempts).toEqual([
			expect.objectContaining({ attempt: 1, dueAt }),
			expect.objectContaining({ attempt: 2, dueAt }),
		]);
		expect(jobFailures(harness)).toEqual([
			expect.objectContaining({
				job: "acme/reports.sendDigest",
				attempt: 1,
				reason: "run_threw",
				retryInMs: 2500,
			}),
		]);
	});
});

describe("a mutation that enqueues what it may not", () => {
	test.each([
		[
			"a job its plugin does not declare",
			"acme/billing.sendInvoiceWithUndeclaredJob",
			"UndeclaredJobError",
			"acme/billing.remindOfInvoice",
		],
		[
			"a payload its job definition rejects",
			"acme/billing.sendInvoiceWithMalformedJob",
			"InvalidJobPayloadError",
			"acme/billing.deliverInvoice",
		],
	])(
		"is rolled back and runs nothing for %s",
		async (_case, operation, name, job) => {
			const deliveries = recordingDeliveries();
			const harness = await start([deliveries.plugin]);
			const workspace = await harness.createWorkspace("Alpha", [
				{ actor: ALICE, role: "owner" },
			]);

			const sent = await harness.call(
				calling(workspace, operation, { amount: 5 }),
			);
			await harness.runJobs();

			expect(sent).toEqual({
				ok: false,
				failure: expect.objectContaining({ code: "internal_error" }),
			});
			expect(harness.logEntries).toContainEqual(
				expect.objectContaining({
					message: "operation failed",
					reason: "execute_threw",
					error: expect.objectContaining({
						name,
						message: expect.stringContaining(job),
					}),
				}),
			);
			expect(
				await harness.call(
					calling(workspace, "acme/billing.countInvoices", {}),
				),
			).toEqual({ ok: true, output: { invoices: 0 } });
			expect(deliveries.run).toEqual([]);
		},
	);
});

describe("a query", () => {
	test("fails when it enqueues a job, and runs nothing", async () => {
		const deliveries = recordingDeliveries();
		const harness = await start([deliveries.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const counted = await harness.call(
			calling(workspace, "acme/billing.countInvoicesAndRemind", {}),
		);
		await harness.runJobs();

		expect(counted).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				error: expect.objectContaining({
					name: "JobEnqueuedByQueryError",
					message: expect.stringContaining(
						"acme/billing.countInvoicesAndRemind",
					),
				}),
			}),
		);
		expect(deliveries.run).toEqual([]);
	});
});

describe("an instance", () => {
	test("runs a job a committed mutation enqueued without its poll interval elapsing", async () => {
		const billingInstance = await startBillingComposedAsInstance();

		const sent = await billingInstance.call("acme/billing.sendInvoice", 5);
		const invoiceId = invoiceIdOf(sent);
		await billingInstance.ranFor(invoiceId);

		expect(billingInstance.run.map((job) => job.payload)).toEqual([
			{ invoiceId },
		]);
	});

	test("runs a job a nested call enqueued without its poll interval elapsing", async () => {
		const billingInstance = await startBillingComposedAsInstance();

		const placed = await billingInstance.call("acme/orders.placeOrder", 5);
		await billingInstance.settled();

		expect(placed).toEqual({ ok: true, output: {} });
		expect(billingInstance.sentInvoiceIds).toHaveLength(1);
		expect(billingInstance.run.map((job) => job.payload)).toEqual(
			billingInstance.sentInvoiceIds.map((invoiceId) => ({ invoiceId })),
		);
	});

	test.each([
		["a mutation that was rolled back", "acme/billing.sendInvoice", -5],
		["a query that enqueued a job", "acme/billing.countInvoicesAndRemind", 5],
	])("runs nothing of %s", async (_case, operation, amount) => {
		const billingInstance = await startBillingComposedAsInstance();

		const called = await billingInstance.call(operation, amount);
		const sent = await billingInstance.call("acme/billing.sendInvoice", 5);
		const invoiceId = invoiceIdOf(sent);
		await billingInstance.ranFor(invoiceId);

		expect(called).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(billingInstance.run.map((job) => job.payload)).toEqual([
			{ invoiceId },
		]);
	});
});

describe("notifying that jobs committed from a nested call", () => {
	test("notifies once the outer job has completed, not while it runs", async () => {
		const enqueued = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const checks = await startNestedJobCommitChecks(async () => {
			enqueued.resolve();
			await finish.promise;
		});
		await checks.call("acme/upkeep.scheduleInvoice");

		const running = checks.runJobs();
		await enqueued.promise;
		const notifiedWhileRunning = checks.jobsCommitted();
		finish.resolve();
		await running;

		expect(notifiedWhileRunning).toBe(0);
		expect(checks.jobsCommitted()).toBe(1);
	});

	test("notifies nothing when the outer job fails after enqueuing, or catches a failed nested call", async () => {
		const checks = await startNestedJobCommitChecks(async () => {
			throw new Error("the hook broke after enqueuing");
		});
		await checks.call("acme/upkeep.scheduleInvoice");
		await checks.runJobs();
		const notifiedAfterOuterFailure = checks.jobsCommitted();

		await checks.call("acme/upkeep.scheduleFailedInvoice");
		await checks.runJobs();

		expect(notifiedAfterOuterFailure).toBe(0);
		expect(checks.jobsCommitted()).toBe(0);
	});

	test("notifies once the outer event is delivered, not while the handler runs", async () => {
		const enqueued = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const checks = await startNestedJobCommitChecks(async () => {
			enqueued.resolve();
			await finish.promise;
		});
		await checks.call("acme/upkeep.announceInvoice");

		const delivering = checks.deliverEvents();
		await enqueued.promise;
		const notifiedWhileHandling = checks.jobsCommitted();
		finish.resolve();
		await delivering;

		expect(notifiedWhileHandling).toBe(0);
		expect(checks.jobsCommitted()).toBe(1);
	});

	test("notifies nothing when the outer handler fails after enqueuing", async () => {
		const checks = await startNestedJobCommitChecks(async () => {
			throw new Error("the hook broke after enqueuing");
		});
		await checks.call("acme/upkeep.announceInvoice");

		await checks.deliverEvents();

		expect(checks.jobsCommitted()).toBe(0);
	});
});
