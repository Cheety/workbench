import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineEventSubscription,
	defineLinkType,
	defineOperation,
	definePlugin,
	defineRight,
	eventSubscriptionCapability,
	type PublishedEvent,
	workspaceDeleted,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { registerEvents } from "./event-registry.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createJobQueue } from "./job-queue.ts";
import { readJobs, registerJobs } from "./job-registry.ts";
import { CORE_OWNER } from "./owner.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { pipelineWithoutOperations } from "./testing/pipeline-without-operations.ts";
import { createFreshDatabase } from "./testing/postgres.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";
import { EVERY_JOB } from "./worker-jobs.ts";
import {
	PURGE_LIMITS,
	type PurgeLimits,
	purgeElapsedWorkspaces,
} from "./workspace-purge.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const DELETED_AT = new Date("2026-11-26T08:00:00.000Z");

const SHORTLY_BEFORE_THE_TRASH_PERIOD_ENDS = new Date(
	"2026-12-26T07:50:00.000Z",
);

const AFTER_THE_TRASH_PERIOD = new Date("2026-12-26T08:10:00.000Z");

const CITES = "acme/library.cites";

type Received = Pick<
	PublishedEvent<unknown>,
	"name" | "version" | "workspace" | "payload"
>;

const bookWrite = defineRight({
	name: "acme/library.book.write",
	defaultRoles: ["owner", "editor"],
});

function library(received: Received[]): PluginPackage {
	return {
		packageName: "@workbench/plugin-library",
		pluginId: "acme/library",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/library",
					capabilities: [eventSubscriptionCapability(workspaceDeleted)],
				},
				rights: [bookWrite],
				linkTypes: [defineLinkType({ name: CITES })],
				operations: [
					defineOperation({
						name: "shelveBook",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ id: z.string(), title: z.string() }),
						output: z.object({}),
						execute: async ({ id, title }, ctx) => {
							await ctx.objects.register([{ type: "book", id, title }]);
							return {};
						},
					}),
				],
				subscriptions: [
					defineEventSubscription({
						event: workspaceDeleted,
						handle: async ({ name, version, workspace, payload }) => {
							received.push({ name, version, workspace, payload });
						},
					}),
				],
			}),
	};
}

type Clock = { now: Date };

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startLibrary(
	clock: Clock,
	received: Received[],
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [library(received)],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

async function deleteWorkspace(
	harness: OperationHarness,
	workspace: string,
): Promise<void> {
	const deleted = await harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.deleteWorkspace",
		input: { workspace },
	});
	if (!deleted.ok) throw new Error(`deleting failed: ${deleted.failure.code}`);
}

async function shelveAndLinkTwoBooks(
	harness: OperationHarness,
	workspace: string,
): Promise<void> {
	for (const id of ["dune", "solaris"]) {
		const shelved = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/library.shelveBook",
			input: { id: `${workspace}-${id}`, title: id },
		});
		if (!shelved.ok)
			throw new Error(`shelving failed: ${shelved.failure.code}`);
	}
	const linked = await harness.call({
		actor: ALICE,
		workspace,
		operation: "core.linkObjects",
		input: {
			from: { plugin: "acme/library", type: "book", id: `${workspace}-dune` },
			to: { plugin: "acme/library", type: "book", id: `${workspace}-solaris` },
			type: CITES,
		},
	});
	if (!linked.ok) throw new Error(`linking failed: ${linked.failure.code}`);
}

async function purgeAt(
	harness: OperationHarness,
	clock: Clock,
	at: Date,
): Promise<void> {
	await harness.runJobs();
	clock.now = at;
	await harness.runJobs();
	await harness.deliverEvents();
}

const rowsOfWorkspaceRow = z.object({
	workspaces: z.number(),
	memberships: z.number(),
	objects: z.number(),
	links: z.number(),
	audit_entries: z.number(),
});

async function rowsOfWorkspace(
	harness: OperationHarness,
	workspace: string,
): Promise<z.infer<typeof rowsOfWorkspaceRow>> {
	const [row] = await harness.sql`
		SELECT
			(SELECT count(*) FROM core.workspaces WHERE id = ${workspace})::integer AS workspaces,
			(SELECT count(*) FROM core.memberships WHERE workspace_id = ${workspace})::integer AS memberships,
			(SELECT count(*) FROM core.objects WHERE workspace_id = ${workspace})::integer AS objects,
			(SELECT count(*) FROM core.links WHERE workspace_id = ${workspace})::integer AS links,
			(SELECT count(*) FROM core.audit_entries WHERE workspace_id = ${workspace})::integer AS audit_entries`;
	return rowsOfWorkspaceRow.parse(row);
}

describe("the purge of a deleted workspace", () => {
	test("publishes WorkspaceDeleted exactly once after the trash period, however often the cron job runs", async () => {
		const clock = { now: DELETED_AT };
		const received: Received[] = [];
		const harness = await startLibrary(clock, received);
		const workspace = await harness.createWorkspace("Shelf", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, workspace);

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);
		await harness.runJobs();
		await harness.deliverEvents();

		expect(received).toEqual([
			{
				name: "core.WorkspaceDeleted",
				version: 1,
				workspace,
				payload: { workspace },
			},
		]);
	});

	test("publishes nothing while the trash period lasts", async () => {
		const clock = { now: DELETED_AT };
		const received: Received[] = [];
		const harness = await startLibrary(clock, received);
		const workspace = await harness.createWorkspace("Shelf", []);
		await deleteWorkspace(harness, workspace);

		await purgeAt(harness, clock, SHORTLY_BEFORE_THE_TRASH_PERIOD_ENDS);

		expect(received).toEqual([]);
	});

	test("publishes nothing for a workspace restored within the trash period", async () => {
		const clock = { now: DELETED_AT };
		const received: Received[] = [];
		const harness = await startLibrary(clock, received);
		const workspace = await harness.createWorkspace("Shelf", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, workspace);
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.restoreWorkspace",
			input: { workspace },
		});

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		expect(received).toEqual([]);
		expect(
			await harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.listWorkspaces",
				input: { limit: 100, cursor: null },
			}),
		).toMatchObject({ output: { workspaces: [{ id: workspace }] } });
	});

	test("removes the workspace with its memberships, objects and links, but keeps its audit entries", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLibrary(clock, []);
		const workspace = await harness.createWorkspace("Shelf", [
			{ actor: ALICE, role: "editor" },
		]);
		await shelveAndLinkTwoBooks(harness, workspace);
		await deleteWorkspace(harness, workspace);

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		expect(await rowsOfWorkspace(harness, workspace)).toEqual({
			workspaces: 0,
			memberships: 0,
			objects: 0,
			links: 0,
			audit_entries: 5,
		});
	});

	test("removes a workspace whose invitations and idempotency keys refer to it", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLibrary(clock, []);
		const workspace = await harness.createWorkspace("Shelf", [
			{ actor: ALICE, role: "editor" },
		]);
		await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.createInvitation",
			input: { workspace, role: "viewer", validDays: 7 },
		});
		await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/library.shelveBook",
			input: { id: "dune", title: "Dune" },
			idempotencyKey: "shelve-dune",
		});
		await deleteWorkspace(harness, workspace);

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		expect(await rowsOfWorkspace(harness, workspace)).toMatchObject({
			workspaces: 0,
			objects: 0,
		});
	});

	test("leaves every other workspace as it is", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLibrary(clock, []);
		const deleted = await harness.createWorkspace("Shelf", [
			{ actor: ALICE, role: "editor" },
		]);
		const kept = await harness.createWorkspace("Archive", [
			{ actor: ALICE, role: "editor" },
		]);
		await shelveAndLinkTwoBooks(harness, kept);
		await deleteWorkspace(harness, deleted);

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		expect(await rowsOfWorkspace(harness, kept)).toEqual({
			workspaces: 1,
			memberships: 1,
			objects: 2,
			links: 1,
			audit_entries: 3,
		});
	});

	test("leaves an audit entry of the core naming the purged workspace", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLibrary(clock, []);
		const workspace = await harness.createWorkspace("Shelf", []);
		await deleteWorkspace(harness, workspace);

		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		expect(
			await harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.listInstanceAuditEntries",
				input: { limit: 1, cursor: null },
			}),
		).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						occurredAt: AFTER_THE_TRASH_PERIOD.toISOString(),
						actor: { kind: "service_account", id: "core" },
						apiTokenId: null,
						operation: "core.purgeElapsedWorkspaces",
						result: "succeeded",
						workspace,
					},
				],
			},
		});
	});

	test("lets the workspace no longer be restored", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLibrary(clock, []);
		const workspace = await harness.createWorkspace("Shelf", []);
		await deleteWorkspace(harness, workspace);
		await purgeAt(harness, clock, AFTER_THE_TRASH_PERIOD);

		const restored = await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.restoreWorkspace",
			input: { workspace },
		});

		expect(restored).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
	});
});

const NOT_STOPPED = new AbortController().signal;

const FIVE_MINUTES_MS = 300_000;

const LIMITED_RUN_STARTED_AT = new Date("2026-12-26T08:05:00.000Z");

type WorkspaceRows = { readonly objects: number; readonly memberships: number };

type LimitedPurge = {
	readonly sql: SQL;
	readonly logEntries: readonly LogEntry[];
	deletedWorkspaceWith(rows: WorkspaceRows): Promise<string>;
	runAgain(): Promise<void>;
	publishedWorkspaceDeleted(workspace: string): Promise<number>;
	remainingRows(workspace: string): Promise<RemainingRows>;
};

const remainingRows = z.tuple([
	z.object({
		workspaces: z.number(),
		objects: z.number(),
		memberships: z.number(),
	}),
]);

type RemainingRows = z.infer<typeof remainingRows>[0];

const databaseCleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of databaseCleanups.splice(0)) await cleanup();
});

async function startLimitedPurge(limits: PurgeLimits): Promise<LimitedPurge> {
	const database = await createFreshDatabase();
	databaseCleanups.push(() => database.drop());
	let now = LIMITED_RUN_STARTED_AT;
	const { logger, entries } = recordingLogger(() => now);
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		NOT_STOPPED,
	);
	const events = registerEvents({ active: [CORE_EVENTS], notActive: [] });
	const purge = readJobs(CORE_OWNER, {
		jobs: undefined,
		cronJobs: [purgeElapsedWorkspaces({ events, limits, logger })],
	});
	const jobs = createJobQueue({
		sql: database.sql,
		cancellation: database.cancellation,
		share: EVERY_JOB,
		jobs: registerJobs(purge.value, []),
		hasCoreSchema: () => true,
		now: () => now,
		newId: () => crypto.randomUUID(),
		newJobId: () => crypto.randomUUID(),
		random: () => 0.5,
		runTimeout: { ms: 10_000, setTimer: setSystemTimer },
		pipeline: pipelineWithoutOperations({
			sql: database.sql,
			now: () => now,
			newId: () => crypto.randomUUID(),
			logger,
		}),
		logger,
	});
	await jobs.runDue(NOT_STOPPED);
	return {
		sql: database.sql,
		logEntries: entries,
		deletedWorkspaceWith: async ({ objects, memberships }) => {
			const workspace = crypto.randomUUID();
			await database.sql`
				INSERT INTO core.workspaces (id, name, created_at, deleted_at)
				VALUES (${workspace}, 'Shelf', ${DELETED_AT}, ${DELETED_AT})`;
			await database.sql`
				INSERT INTO core.objects (plugin, type, id, workspace_id, title)
				SELECT 'acme/library', 'book', ${workspace} || '-' || n, ${workspace}, 'Book ' || n
				FROM generate_series(1, ${objects}::integer) AS n`;
			await database.sql`
				INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at)
				SELECT ${workspace}, 'service_account', 'agent-' || n, 'viewer', ${DELETED_AT}
				FROM generate_series(1, ${memberships}::integer) AS n`;
			return workspace;
		},
		runAgain: async () => {
			now = new Date(now.getTime() + FIVE_MINUTES_MS);
			await jobs.runDue(NOT_STOPPED);
		},
		publishedWorkspaceDeleted: async (workspace) => {
			const [row] = z
				.array(z.object({ published: z.number() }))
				.length(1)
				.parse(
					await database.sql`
						SELECT count(*)::integer AS published FROM core.events
						WHERE name = 'core.WorkspaceDeleted' AND workspace_id = ${workspace}`,
				);
			return row?.published ?? 0;
		},
		remainingRows: async (workspace) => {
			const [row] = remainingRows.parse(
				await database.sql`
					SELECT
						(SELECT count(*) FROM core.workspaces WHERE id = ${workspace})::integer AS workspaces,
						(SELECT count(*) FROM core.objects WHERE workspace_id = ${workspace})::integer AS objects,
						(SELECT count(*) FROM core.memberships WHERE workspace_id = ${workspace})::integer AS memberships`,
			);
			return row;
		},
	};
}

async function publishedAfterEachRun(
	purge: LimitedPurge,
	workspace: string,
	runs: number,
): Promise<number[]> {
	const published: number[] = [];
	for (let run = 0; run < runs; run += 1) {
		await purge.runAgain();
		published.push(await purge.publishedWorkspaceDeleted(workspace));
	}
	return published;
}

describe("the purge of a workspace that fails", () => {
	test("leaves that workspace for the next run, purges the others and logs the failure", async () => {
		const purge = await startLimitedPurge(PURGE_LIMITS);
		const failing = await purge.deletedWorkspaceWith({
			objects: 1,
			memberships: 1,
		});
		const purgeable = await purge.deletedWorkspaceWith({
			objects: 1,
			memberships: 1,
		});
		await purge.sql`
			CREATE TABLE public.unpurged_references (
				workspace_id uuid NOT NULL REFERENCES core.workspaces (id)
			)`;
		await purge.sql`INSERT INTO public.unpurged_references VALUES (${failing})`;

		await purge.runAgain();

		expect({
			failing: await purge.publishedWorkspaceDeleted(failing),
			purgeable: await purge.publishedWorkspaceDeleted(purgeable),
		}).toEqual({ failing: 0, purgeable: 1 });
		expect(await purge.remainingRows(failing)).toEqual({
			workspaces: 1,
			objects: 1,
			memberships: 1,
		});
		expect(purge.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "workspace not purged",
				workspace: failing,
				error: expect.objectContaining({ name: "PostgresError" }),
			}),
		);
	});
});

describe("the purge of a workspace with more rows than one run removes", () => {
	test("finishes over several runs and publishes WorkspaceDeleted exactly once", async () => {
		const purge = await startLimitedPurge({
			workspacesPerRun: 10,
			rowsPerRun: 2,
		});
		const workspace = await purge.deletedWorkspaceWith({
			objects: 5,
			memberships: 0,
		});

		const published = await publishedAfterEachRun(purge, workspace, 4);

		expect(published).toEqual([0, 0, 1, 1]);
	});

	test("counts every row of the workspace, not only its objects, against the limit of a run", async () => {
		const purge = await startLimitedPurge({
			workspacesPerRun: 10,
			rowsPerRun: 2,
		});
		const workspace = await purge.deletedWorkspaceWith({
			objects: 0,
			memberships: 3,
		});

		const published = await publishedAfterEachRun(purge, workspace, 2);

		expect(published).toEqual([0, 1]);
	});

	test("finishes a workspace whose rows fill a run exactly within that run", async () => {
		const purge = await startLimitedPurge({
			workspacesPerRun: 10,
			rowsPerRun: 2,
		});
		const workspace = await purge.deletedWorkspaceWith({
			objects: 1,
			memberships: 1,
		});

		const published = await publishedAfterEachRun(purge, workspace, 1);

		expect(published).toEqual([1]);
	});
});
