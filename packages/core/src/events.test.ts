import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	DATABASE_CAPABILITY,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	defineOperationContract,
	definePlugin,
	type EventSubscription,
	eventSubscriptionCapability,
	InvokedOperationFailedError,
	type OperationContext,
	type OperationInvoker,
	type PublishedEvent,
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
import type { PluginPackage } from "./kernel.ts";
import { grantMembership } from "./memberships.ts";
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
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { EVERY_JOB } from "./worker-jobs.ts";
import { createWorkspace } from "./workspaces.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const entryAdded = defineEvent({
	plugin: "acme/ledger",
	name: "EntryAdded",
	version: 1,
	payload: z.object({ entryId: z.string() }),
});

const invoiceSent = defineEvent({
	plugin: "acme/billing",
	name: "InvoiceSent",
	version: 1,
	payload: z.object({ entryId: z.string() }),
});

const billing: PluginPackage = {
	packageName: "@workbench/plugin-billing",
	pluginId: "acme/billing",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({ manifest: { name: "acme/billing" }, events: [invoiceSent] }),
};

const addEntry = defineOperation({
	name: "addEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ amount: z.number().int() }),
	output: z.object({ id: z.string() }),
	execute: async ({ amount }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, amount) VALUES (${id}, ${amount})`;
		const payload = { entryId: id, amount };
		await ctx.publish(entryAdded, payload);
		if (amount < 0) throw new Error("an entry needs a positive amount");
		return { id };
	},
});

const entryAddedOfAnyPayload = defineEvent({
	...entryAdded,
	payload: z.unknown(),
});

const entryRemoved = defineEvent({
	plugin: "acme/ledger",
	name: "EntryRemoved",
	version: 1,
	payload: z.object({ entryId: z.string() }),
});

function addingEntryAndPublishing(
	name: string,
	publish: (ctx: OperationContext, entryId: string) => Promise<void>,
) {
	return defineOperation({
		...addEntry,
		name,
		execute: async ({ amount }, ctx) => {
			const id = ctx.newId();
			await ctx.sql`INSERT INTO entries (id, amount) VALUES (${id}, ${amount})`;
			await publish(ctx, id);
			return { id };
		},
	});
}

const addEntryWithUndeclaredEvent = addingEntryAndPublishing(
	"addEntryWithUndeclaredEvent",
	(ctx, entryId) => ctx.publish(entryRemoved, { entryId }),
);

const addEntryWithForeignEvent = addingEntryAndPublishing(
	"addEntryWithForeignEvent",
	(ctx, entryId) => ctx.publish(invoiceSent, { entryId }),
);

const addEntryWithMalformedEvent = addingEntryAndPublishing(
	"addEntryWithMalformedEvent",
	(ctx) => ctx.publish(entryAddedOfAnyPayload, { entryId: 7 }),
);

const addEntryWithoutEvent = addingEntryAndPublishing(
	"addEntryWithoutEvent",
	async () => {},
);

const countEntries = defineOperation({
	name: "countEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ entries: z.number() }),
	execute: async (_input, ctx) => {
		const [row] = await ctx.sql`SELECT count(*)::int AS entries FROM entries`;
		return z.object({ entries: z.number() }).parse(row);
	},
});

const announceCount = defineOperation({
	...countEntries,
	name: "announceCount",
	execute: async (_input, ctx) => {
		await ctx.publish(entryAdded, { entryId: ctx.newId() });
		return { entries: 0 };
	},
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/ledger", capabilities: [DATABASE_CAPABILITY] },
			rights: [
				{ name: "acme/ledger.entry.add", defaultRoles: ["owner"] },
				{ name: "acme/ledger.entry.read", defaultRoles: ["owner"] },
			],
			operations: [
				addEntry,
				addEntryWithUndeclaredEvent,
				addEntryWithForeignEvent,
				addEntryWithMalformedEvent,
				addEntryWithoutEvent,
				countEntries,
				announceCount,
			],
			events: [entryAdded],
		}),
	loadMigrations: async () => [
		{
			name: "0001_create_entries.sql",
			sql: "CREATE TABLE entries (id uuid PRIMARY KEY, amount integer NOT NULL);",
		},
	],
};

type EntryAdded = PublishedEvent<{ entryId: string }>;

function subscriber(
	name: string,
	handle: EventSubscription<{ entryId: string }>["handle"],
): PluginPackage {
	return {
		packageName: `@workbench/plugin-${name}`,
		pluginId: name,
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name,
					capabilities: [eventSubscriptionCapability(entryAdded)],
				},
				subscriptions: [defineEventSubscription({ event: entryAdded, handle })],
			}),
	};
}

const TALLY_MIGRATIONS = [
	{
		name: "0001_create_tallied_entries.sql",
		sql: "CREATE TABLE tallied_entries (event_id uuid PRIMARY KEY, entry_id uuid NOT NULL);",
	},
];

const listTallied = defineOperation({
	name: "listTallied",
	kind: "query",
	target: "workspace",
	right: "acme/tally.entry.read",
	input: z.object({}),
	output: z.object({ entryIds: z.array(z.string()) }),
	execute: async (_input, ctx) => {
		const rows =
			await ctx.sql`SELECT entry_id FROM tallied_entries ORDER BY entry_id`;
		return {
			entryIds: z
				.array(z.object({ entry_id: z.string() }))
				.parse(rows)
				.map((row) => row.entry_id),
		};
	},
});

function tally(
	handle: EventSubscription<{ entryId: string }>["handle"],
): PluginPackage {
	return {
		packageName: "@workbench/plugin-tally",
		pluginId: "acme/tally",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/tally",
					capabilities: [
						DATABASE_CAPABILITY,
						eventSubscriptionCapability(entryAdded),
					],
				},
				rights: [{ name: "acme/tally.entry.read", defaultRoles: ["owner"] }],
				operations: [listTallied],
				subscriptions: [defineEventSubscription({ event: entryAdded, handle })],
			}),
		loadMigrations: async () => TALLY_MIGRATIONS,
	};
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

function recording(name: string) {
	const received: EntryAdded[] = [];
	const plugin = subscriber(name, async (event) => {
		received.push(event);
	});
	return { plugin, received };
}

const harnesses: OperationHarness[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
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

const addEntryContract = defineOperationContract("acme/ledger", {
	name: "addEntry",
	input: z.object({ amount: z.number().int() }),
	output: z.object({ id: z.string() }),
});

function recordingScheduler(afterInvoking: () => Promise<void>) {
	const postedEntryIds: string[] = [];
	const postEntry = defineJob({
		name: "postEntry",
		payload: z.object({ amount: z.number().int() }),
		maxAttempts: 3,
		run: async (job, ctx) => {
			const added = await ctx.invoke(addEntryContract, {
				workspace: job.workspace,
				input: { amount: job.payload.amount },
			});
			postedEntryIds.push(added.id);
			await afterInvoking();
		},
	});
	const scheduleEntry = defineOperation({
		name: "scheduleEntry",
		kind: "mutation",
		target: "workspace",
		right: "acme/scheduler.entry.schedule",
		input: z.object({ amount: z.number().int() }),
		output: z.object({}),
		execute: async ({ amount }, ctx) => {
			await ctx.enqueue(postEntry, { amount });
			return {};
		},
	});
	const plugin: PluginPackage = {
		packageName: "@workbench/plugin-scheduler",
		pluginId: "acme/scheduler",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name: "acme/scheduler" },
				rights: [
					{ name: "acme/scheduler.entry.schedule", defaultRoles: ["owner"] },
				],
				operations: [scheduleEntry],
				jobs: [postEntry],
			}),
	};
	return { plugin, postedEntryIds };
}

function recordingAwaitable(name: string) {
	const received: EntryAdded[] = [];
	const awaited = new Map<string, () => void>();
	const plugin = subscriber(name, async (event) => {
		received.push(event);
		awaited.get(event.payload.entryId)?.();
	});
	const receivedEntry = (entryId: string): Promise<void> => {
		if (received.some((event) => event.payload.entryId === entryId)) {
			return Promise.resolve();
		}
		const arrival = Promise.withResolvers<void>();
		awaited.set(entryId, arrival.resolve);
		return arrival.promise;
	};
	return { plugin, received, receivedEntry };
}

async function startLedgerComposedAsInstance() {
	const clock = adjustableClock("2026-11-27T09:00:00.000Z");
	const newId = ascendingIds();
	const database = await migratedDatabase();
	const { logger } = recordingLogger(clock.now);
	const statistics = recordingAwaitable("acme/statistics");
	const pollTimer = nonFiringPollTimer();
	const scheduler = recordingScheduler(pollTimer.waitUntilIdleIfWoken);
	const plugins = await startInstancePlugins({
		sql: database.sql,
		runner: migrationRunner(database),
		packages: [ledger, scheduler.plugin, statistics.plugin],
		now: clock.now,
		newId,
		logger,
	});
	cleanups.push(async () => {
		await plugins.deactivate();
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
		received: statistics.received,
		receivedEntry: statistics.receivedEntry,
		postedEntryIds: scheduler.postedEntryIds,
		settled: pollTimer.settled,
	};
}

const ENTRY_REQUESTED = defineEvent({
	plugin: "acme/upkeep",
	name: "EntryRequested",
	version: 1,
	payload: z.object({}),
});

function upkeep(afterPublishing: () => Promise<void>): PluginPackage {
	const postEntry = async (
		workspace: WorkspaceId,
		ctx: { readonly invoke: OperationInvoker["invoke"] },
	) => {
		await ctx.invoke(addEntryContract, {
			workspace,
			input: { amount: 5 },
		});
		await afterPublishing();
	};
	const postEntryLater = defineJob({
		name: "postEntryLater",
		payload: z.object({}),
		maxAttempts: 3,
		run: (job, ctx) => postEntry(job.workspace, ctx),
	});
	const catchFailedEntry = defineJob({
		name: "catchFailedEntry",
		payload: z.object({}),
		maxAttempts: 3,
		run: async (job, ctx) => {
			try {
				await ctx.invoke(addEntryContract, {
					workspace: job.workspace,
					input: { amount: -5 },
				});
			} catch (error) {
				if (!(error instanceof InvokedOperationFailedError)) throw error;
			}
		},
	});
	const scheduleEntry = defineOperation({
		name: "scheduleEntry",
		kind: "mutation",
		target: "workspace",
		right: "acme/upkeep.entry.schedule",
		input: z.object({}),
		output: z.object({}),
		execute: async (_input, ctx) => {
			await ctx.enqueue(postEntryLater, {});
			return {};
		},
	});
	const scheduleFailedEntry = defineOperation({
		...scheduleEntry,
		name: "scheduleFailedEntry",
		execute: async (_input, ctx) => {
			await ctx.enqueue(catchFailedEntry, {});
			return {};
		},
	});
	const announceEntry = defineOperation({
		...scheduleEntry,
		name: "announceEntry",
		execute: async (_input, ctx) => {
			await ctx.publish(ENTRY_REQUESTED, {});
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
					capabilities: [eventSubscriptionCapability(ENTRY_REQUESTED)],
				},
				rights: [
					{ name: "acme/upkeep.entry.schedule", defaultRoles: ["owner"] },
				],
				operations: [scheduleEntry, scheduleFailedEntry, announceEntry],
				events: [ENTRY_REQUESTED],
				jobs: [postEntryLater, catchFailedEntry],
				subscriptions: [
					defineEventSubscription({
						event: ENTRY_REQUESTED,
						handle: (event, ctx) => postEntry(event.workspace, ctx),
					}),
				],
			}),
	};
}

async function startNestedEventCommitChecks(
	afterPublishing: () => Promise<void>,
) {
	const clock = adjustableClock("2026-11-27T09:00:00.000Z");
	const newId = ascendingIds();
	const database = await migratedDatabase();
	const { logger } = recordingLogger(clock.now);
	const plugins = await startInstancePlugins({
		sql: database.sql,
		runner: migrationRunner(database),
		packages: [ledger, upkeep(afterPublishing)],
		now: clock.now,
		newId,
		logger,
	});
	cleanups.push(async () => {
		await plugins.deactivate();
	});
	const upkeepServiceAccount = await getPluginServiceAccount(
		database.sql,
		pluginOwner("acme/upkeep"),
	);
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: upkeepServiceAccount,
		role: roleName("owner"),
		createdAt: clock.now(),
	});
	let eventsCommittedCount = 0;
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
		eventsCommitted: () => {
			eventsCommittedCount += 1;
		},
		jobs: plugins.jobs,
		newJobId: newId,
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
				| "acme/upkeep.scheduleEntry"
				| "acme/upkeep.scheduleFailedEntry"
				| "acme/upkeep.announceEntry",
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
			eventsCommittedCount = 0;
			return jobQueue.runDue(NOT_STOPPED);
		},
		deliverEvents: () => {
			eventsCommittedCount = 0;
			return delivery.deliverDue(NOT_STOPPED);
		},
		eventsCommitted: () => eventsCommittedCount,
	};
}

async function migratedDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	await migrateCoreSchema(
		migrationRunner(database),
		CORE_MIGRATIONS_DIRECTORY,
		NOT_STOPPED,
	);
	const now = new Date("2026-11-27T09:00:00.000Z");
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
	return database;
}

function migrationRunner(database: FreshDatabase): MigrationRunner {
	return {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 10_000,
		statementTimeoutMs: 60_000,
		logger: recordingLogger().logger,
	};
}

async function startInstanceOn(
	database: FreshDatabase,
	packages: readonly PluginPackage[],
) {
	const { logger } = recordingLogger();
	const plugins = await startInstancePlugins({
		sql: database.sql,
		runner: migrationRunner(database),
		packages,
		now: () => new Date("2026-11-27T09:00:00.000Z"),
		newId: () => crypto.randomUUID(),
		logger,
	});
	const sources = {
		sql: database.sql,
		events: plugins.events,
		now: () => new Date("2026-11-27T09:00:00.000Z"),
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
	const delivery = createEventDelivery({
		...sources,
		cancellation: database.cancellation,
		hasCoreSchema: () => true,
		handlerTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline,
		collabReader: collabReaderOf,
	});
	return {
		failures: plugins.failures,
		addEntry: () =>
			pipeline.invoke({
				operation: "acme/ledger.addEntry",
				actor: ALICE,
				apiToken: null,
				idempotencyKey: null,
				workspace: WORKSPACE,
				input: { amount: 5 },
				correlationId: "request-1",
			}),
		deliverEvents: () => delivery.deliverDue(NOT_STOPPED),
		stop: () => plugins.deactivate(),
	};
}

function failingToActivate(plugin: PluginPackage): PluginPackage {
	return {
		...plugin,
		loadDefinition: async () => ({
			...z.looseObject({}).parse(await plugin.loadDefinition()),
			activate: async () => {
				throw new Error("the statistics store is unreachable");
			},
		}),
	};
}

const statisticsWithoutCapability: PluginPackage = {
	packageName: "@workbench/plugin-statistics",
	pluginId: "acme/statistics",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/statistics" },
			subscriptions: [
				defineEventSubscription({ event: entryAdded, handle: async () => {} }),
			],
		}),
};

function recordingForecastRequiringWeather() {
	const received: EntryAdded[] = [];
	const plugin: PluginPackage = {
		packageName: "@workbench/plugin-forecast",
		pluginId: "acme/forecast",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/forecast",
					requires: { "acme/weather": "^1.0.0" },
					capabilities: [eventSubscriptionCapability(entryAdded)],
				},
				subscriptions: [
					defineEventSubscription({
						event: entryAdded,
						handle: async (event) => {
							received.push(event);
						},
					}),
				],
			}),
	};
	return { plugin, received };
}

const weather: PluginPackage = {
	packageName: "@workbench/plugin-weather",
	pluginId: "acme/weather",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({ manifest: { name: "acme/weather" } }),
};

async function start(
	plugins: readonly PluginPackage[],
	options: Omit<OperationHarnessOptions, "plugins"> = {},
): Promise<OperationHarness> {
	const harness = await startOperationHarness({ ...options, plugins });
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

function addingEntry(workspace: string, amount: number) {
	return calling(workspace, "acme/ledger.addEntry", { amount });
}

function calling(workspace: string, operation: string, input: unknown) {
	return { actor: ALICE, workspace, operation, input };
}

const addedEntry = z.object({
	ok: z.literal(true),
	output: z.object({ id: z.string() }),
});

async function addEntryTo(
	harness: OperationHarness,
	workspace: string,
	amount: number,
): Promise<string> {
	const added = await harness.call(addingEntry(workspace, amount));
	return addedEntry.parse(added).output.id;
}

function deliveryFailures(harness: OperationHarness) {
	return harness.logEntries.filter(
		(entry) => entry.message === "event not delivered",
	);
}

describe("an event a mutation publishes", () => {
	test("reaches the handler of a plugin that subscribed to it, with id, time, version, workspace and payload", async () => {
		const statistics = recording("acme/statistics");
		const harness = await start([ledger, statistics.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const entryId = await addEntryTo(harness, workspace, 5);
		await harness.deliverEvents();

		expect(statistics.received).toEqual([
			{
				id: "00000000-0000-4000-e000-000000000001",
				name: "acme/ledger.EntryAdded",
				version: 1,
				occurredAt: new Date("2026-11-26T08:00:00.000Z"),
				workspace,
				payload: { entryId },
			},
		]);
		expect(harness.logEntries).toContainEqual({
			time: "2026-11-26T08:00:00.000Z",
			level: "debug",
			message: "event delivered",
			eventId: "00000000-0000-4000-e000-000000000001",
			event: "acme/ledger.EntryAdded",
			subscriber: "acme/statistics",
		});
	});

	test("is never delivered when the mutation is rolled back", async () => {
		const statistics = recording("acme/statistics");
		const harness = await start([ledger, statistics.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call(addingEntry(workspace, -5));
		await harness.deliverEvents();

		expect(added).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(statistics.received).toEqual([]);
	});

	test("is handled in a transaction on the schema of the subscribing plugin", async () => {
		const harness = await start([
			ledger,
			tally(async (event, ctx) => {
				await ctx.sql`INSERT INTO tallied_entries (event_id, entry_id) VALUES (${event.id}, ${event.payload.entryId})`;
			}),
		]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const entryId = await addEntryTo(harness, workspace, 5);
		await harness.deliverEvents();

		expect(
			await harness.call(calling(workspace, "acme/tally.listTallied", {})),
		).toEqual({ ok: true, output: { entryIds: [entryId] } });
	});

	test("reaches each subscribing plugin once, however often events are delivered", async () => {
		const statistics = recording("acme/statistics");
		const search = recording("acme/search");
		const harness = await start([ledger, statistics.plugin, search.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		await harness.call(addingEntry(workspace, 5));
		await harness.call(addingEntry(workspace, 6));
		await harness.deliverEvents();
		await harness.deliverEvents();

		const delivered = [
			"00000000-0000-4000-e000-000000000001",
			"00000000-0000-4000-e000-000000000002",
		];
		expect(statistics.received.map((event) => event.id)).toEqual(delivered);
		expect(search.received.map((event) => event.id)).toEqual(delivered);
	});
});

describe("an event whose handler fails", () => {
	test("is delivered again with the same id once its retry is due, and tells the operator why it failed", async () => {
		const clock = adjustableClock("2026-11-27T09:00:00.000Z");
		const attempts: string[] = [];
		const flaky = subscriber("acme/flaky", async (event) => {
			attempts.push(event.id);
			if (attempts.length <= 2) throw new Error("the index is locked");
		});
		const harness = await start([ledger, flaky], { now: clock.now });
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		await harness.call(addingEntry(workspace, 5));

		await harness.deliverEvents();
		await harness.deliverEvents();
		const attemptsBeforeRetryIsDue = attempts.length;
		clock.advanceBy(ONE_HOUR_MS);
		await harness.deliverEvents();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.deliverEvents();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.deliverEvents();

		const event = "00000000-0000-4000-e000-000000000001";
		expect(attemptsBeforeRetryIsDue).toBe(1);
		expect(attempts).toEqual([event, event, event]);
		expect(deliveryFailures(harness)).toEqual([
			{
				time: "2026-11-27T09:00:00.000Z",
				level: "error",
				message: "event not delivered",
				eventId: event,
				event: "acme/ledger.EntryAdded",
				subscriber: "acme/flaky",
				reason: "handler_threw",
				error: expect.objectContaining({
					name: "Error",
					message: "the index is locked",
				}),
				attempt: 1,
				retryInMs: 500,
			},
			expect.objectContaining({ eventId: event, attempt: 2, retryInMs: 1000 }),
		]);
	});

	test("still reaches the other subscribing plugins and takes later events to the failing one", async () => {
		const statistics = recording("acme/statistics");
		const handled: string[] = [];
		const refused: string[] = [];
		const choosy = subscriber("acme/choosy", async (event) => {
			if (refused.includes(event.payload.entryId))
				throw new Error("not this one");
			handled.push(event.payload.entryId);
		});
		const harness = await start([ledger, choosy, statistics.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const refusedEntry = await addEntryTo(harness, workspace, 5);
		refused.push(refusedEntry);
		const laterEntry = await addEntryTo(harness, workspace, 6);
		await harness.deliverEvents();

		expect(statistics.received.map((event) => event.payload.entryId)).toEqual([
			refusedEntry,
			laterEntry,
		]);
		expect(handled).toEqual([laterEntry]);
	});

	test("leaves nothing behind of what the failed handler wrote", async () => {
		const clock = adjustableClock("2026-11-27T09:00:00.000Z");
		let attempts = 0;
		const harness = await start(
			[
				ledger,
				tally(async (event, ctx) => {
					attempts += 1;
					await ctx.sql`INSERT INTO tallied_entries (event_id, entry_id) VALUES (${ctx.newId()}, ${event.payload.entryId})`;
					if (attempts === 1) throw new Error("failed after writing");
				}),
			],
			{ now: clock.now },
		);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const entryId = await addEntryTo(harness, workspace, 5);

		await harness.deliverEvents();
		clock.advanceBy(ONE_HOUR_MS);
		await harness.deliverEvents();

		expect(
			await harness.call(calling(workspace, "acme/tally.listTallied", {})),
		).toEqual({ ok: true, output: { entryIds: [entryId] } });
	});

	test("is not handed a payload that the event definition of the subscribing plugin rejects", async () => {
		const received: unknown[] = [];
		const strict: PluginPackage = {
			packageName: "@workbench/plugin-strict",
			pluginId: "acme/strict",
			version: "1.0.0",
			loadDefinition: async () =>
				definePlugin({
					manifest: {
						name: "acme/strict",
						capabilities: [eventSubscriptionCapability(entryAdded)],
					},
					subscriptions: [
						defineEventSubscription({
							event: defineEvent({
								...entryAdded,
								payload: z.object({
									entryId: z.string(),
									currency: z.string(),
								}),
							}),
							handle: async (event) => {
								received.push(event);
							},
						}),
					],
				}),
		};
		const harness = await start([ledger, strict]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		await harness.call(addingEntry(workspace, 5));
		await harness.deliverEvents();

		expect(received).toEqual([]);
		expect(deliveryFailures(harness)).toEqual([
			expect.objectContaining({
				subscriber: "acme/strict",
				reason: "invalid_payload",
				issues: [expect.objectContaining({ path: ["currency"] })],
				attempt: 1,
			}),
		]);
	});
});

describe("an event published while a subscribing plugin has a load failure", () => {
	test("reaches the handler once the instance starts again with the plugin active", async () => {
		const database = await migratedDatabase();
		const statistics = recording("acme/statistics");
		const beforeRestart = await startInstanceOn(database, [
			ledger,
			failingToActivate(statistics.plugin),
		]);
		const added = await beforeRestart.addEntry();
		await beforeRestart.deliverEvents();
		const receivedBeforeRestart = [...statistics.received];
		await beforeRestart.stop();

		const afterRestart = await startInstanceOn(database, [
			ledger,
			statistics.plugin,
		]);
		cleanups.push(async () => {
			await afterRestart.stop();
		});
		await afterRestart.deliverEvents();

		expect(beforeRestart.failures).toEqual([
			expect.objectContaining({
				plugin: "acme/statistics",
				reason: "activation_failed",
			}),
		]);
		expect(added).toEqual(expect.objectContaining({ ok: true }));
		expect(receivedBeforeRestart).toEqual([]);
		expect(statistics.received).toEqual([
			expect.objectContaining({ name: "acme/ledger.EntryAdded" }),
		]);
	});

	test("reaches each enabled plugin whose valid definition subscribed to it once that plugin is active, and never one whose definition was invalid", async () => {
		const database = await migratedDatabase();
		const statistics = recording("acme/statistics");
		const reports = recording("acme/reports");
		const forecast = recordingForecastRequiringWeather();
		const beforeRestart = await startInstanceOn(database, [
			ledger,
			statisticsWithoutCapability,
			failingToActivate(reports.plugin),
			forecast.plugin,
		]);
		const added = await beforeRestart.addEntry();
		await beforeRestart.stop();

		const afterRestart = await startInstanceOn(database, [
			ledger,
			statistics.plugin,
			reports.plugin,
			weather,
			forecast.plugin,
		]);
		cleanups.push(async () => {
			await afterRestart.stop();
		});
		await afterRestart.deliverEvents();

		const entryId = addedEntry.parse(added).output.id;
		expect(afterRestart.failures).toEqual([]);
		expect(reports.received.map((event) => event.payload)).toEqual([
			{ entryId },
		]);
		expect(forecast.received.map((event) => event.payload)).toEqual([
			{ entryId },
		]);
		expect(statistics.received).toEqual([]);
	});
});

describe("a mutation that publishes what it may not", () => {
	test.each([
		[
			"an event its plugin does not declare",
			"acme/ledger.addEntryWithUndeclaredEvent",
			"UndeclaredEventError",
			"acme/ledger.EntryRemoved",
		],
		[
			"an event of another plugin",
			"acme/ledger.addEntryWithForeignEvent",
			"UndeclaredEventError",
			"acme/billing.InvoiceSent",
		],
		[
			"a payload its event definition rejects",
			"acme/ledger.addEntryWithMalformedEvent",
			"InvalidEventPayloadError",
			"acme/ledger.EntryAdded",
		],
	])(
		"is rolled back and delivers nothing for %s",
		async (_case, operation, name, event) => {
			const statistics = recording("acme/statistics");
			const harness = await start([ledger, billing, statistics.plugin]);
			const workspace = await harness.createWorkspace("Alpha", [
				{ actor: ALICE, role: "owner" },
			]);

			const added = await harness.call(
				calling(workspace, operation, { amount: 5 }),
			);
			await harness.deliverEvents();

			expect(added).toEqual({
				ok: false,
				failure: expect.objectContaining({ code: "internal_error" }),
			});
			expect(harness.logEntries).toContainEqual(
				expect.objectContaining({
					message: "operation failed",
					reason: "execute_threw",
					error: expect.objectContaining({
						name,
						message: expect.stringContaining(event),
					}),
				}),
			);
			expect(
				await harness.call(calling(workspace, "acme/ledger.countEntries", {})),
			).toEqual({ ok: true, output: { entries: 0 } });
			expect(statistics.received).toEqual([]);
		},
	);
});

describe("a query", () => {
	test("fails when it publishes an event, and delivers nothing", async () => {
		const statistics = recording("acme/statistics");
		const harness = await start([ledger, statistics.plugin]);
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);

		const announced = await harness.call(
			calling(workspace, "acme/ledger.announceCount", {}),
		);
		await harness.deliverEvents();

		expect(announced).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				error: expect.objectContaining({
					name: "EventPublishedByQueryError",
					message: expect.stringContaining("acme/ledger.announceCount"),
				}),
			}),
		);
		expect(statistics.received).toEqual([]);
	});
});

describe("an instance", () => {
	test("delivers an event a committed mutation published without its poll interval elapsing", async () => {
		const ledgerAndStatistics = await startLedgerComposedAsInstance();

		const added = await ledgerAndStatistics.call("acme/ledger.addEntry", 5);
		const { id } = addedEntry.parse(added).output;
		await ledgerAndStatistics.receivedEntry(id);

		expect(ledgerAndStatistics.received.map((event) => event.payload)).toEqual([
			{ entryId: id },
		]);
	});

	test("delivers an event a nested call published without its poll interval elapsing", async () => {
		const ledgerAndStatistics = await startLedgerComposedAsInstance();

		const scheduled = await ledgerAndStatistics.call(
			"acme/scheduler.scheduleEntry",
			5,
		);
		await ledgerAndStatistics.settled();

		expect(scheduled).toEqual({ ok: true, output: {} });
		expect(ledgerAndStatistics.postedEntryIds).toHaveLength(1);
		expect(ledgerAndStatistics.received.map((event) => event.payload)).toEqual(
			ledgerAndStatistics.postedEntryIds.map((entryId) => ({ entryId })),
		);
	});

	test.each([
		["a mutation that was rolled back", "acme/ledger.addEntry", -5],
		["a query that published an event", "acme/ledger.announceCount", 5],
	])("delivers nothing of %s", async (_case, operation, amount) => {
		const ledgerAndStatistics = await startLedgerComposedAsInstance();

		const called = await ledgerAndStatistics.call(operation, amount);
		const added = await ledgerAndStatistics.call("acme/ledger.addEntry", 5);
		const { id } = addedEntry.parse(added).output;
		await ledgerAndStatistics.receivedEntry(id);

		expect(called).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(ledgerAndStatistics.received.map((event) => event.payload)).toEqual([
			{ entryId: id },
		]);
	});
});

describe("notifying that events committed from a nested call", () => {
	test("notifies once the outer job has completed, not while it runs", async () => {
		const published = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const checks = await startNestedEventCommitChecks(async () => {
			published.resolve();
			await finish.promise;
		});
		await checks.call("acme/upkeep.scheduleEntry");

		const running = checks.runJobs();
		await published.promise;
		const notifiedWhileRunning = checks.eventsCommitted();
		finish.resolve();
		await running;

		expect(notifiedWhileRunning).toBe(0);
		expect(checks.eventsCommitted()).toBe(1);
	});

	test("notifies nothing when the outer job fails after publishing, or catches a failed nested call", async () => {
		const checks = await startNestedEventCommitChecks(async () => {
			throw new Error("the hook broke after publishing");
		});
		await checks.call("acme/upkeep.scheduleEntry");
		await checks.runJobs();
		const notifiedAfterOuterFailure = checks.eventsCommitted();

		await checks.call("acme/upkeep.scheduleFailedEntry");
		await checks.runJobs();

		expect(notifiedAfterOuterFailure).toBe(0);
		expect(checks.eventsCommitted()).toBe(0);
	});

	test("notifies once the outer event is delivered, not while the handler runs", async () => {
		const published = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const checks = await startNestedEventCommitChecks(async () => {
			published.resolve();
			await finish.promise;
		});
		await checks.call("acme/upkeep.announceEntry");

		const delivering = checks.deliverEvents();
		await published.promise;
		const notifiedWhileHandling = checks.eventsCommitted();
		finish.resolve();
		await delivering;

		expect(notifiedWhileHandling).toBe(0);
		expect(checks.eventsCommitted()).toBe(1);
	});

	test("notifies nothing when the outer handler fails after publishing", async () => {
		const checks = await startNestedEventCommitChecks(async () => {
			throw new Error("the hook broke after publishing");
		});
		await checks.call("acme/upkeep.announceEntry");

		await checks.deliverEvents();

		expect(checks.eventsCommitted()).toBe(0);
	});
});
