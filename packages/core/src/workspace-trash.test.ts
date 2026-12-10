import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	definePlugin,
	eventSubscriptionCapability,
} from "@workbench/sdk";
import { z } from "zod";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = [
	"core.deleteWorkspace",
	"core.restoreWorkspace",
	"core.listWorkspaces",
	"core.listInstanceAuditEntries",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const DELETED_AT = new Date("2026-11-26T08:00:00.000Z");

const LAST_RESTORABLE_AT = new Date("2026-12-26T07:59:59.999Z");

const TRASH_PERIOD_ENDED_AT = new Date("2026-12-26T08:00:00.000Z");

const readEntries = defineOperation({
	name: "readEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ read: z.boolean() }),
	execute: async () => ({ read: true }),
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/ledger" },
			rights: [
				{
					name: "acme/ledger.entry.read",
					defaultRoles: ["owner", "editor", "viewer"],
				},
			],
			operations: [readEntries],
		}),
};

type Clock = { now: Date };

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startLedger(clock: Clock): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [ledger],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

function deleteWorkspace(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.deleteWorkspace",
		input: { workspace },
	});
}

function restoreWorkspace(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.restoreWorkspace",
		input: { workspace },
	});
}

function instanceAuditOf(harness: OperationHarness) {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.listInstanceAuditEntries",
		input: { limit: 100, cursor: null },
	});
}

function listWorkspacesOf(harness: OperationHarness, actor: Actor) {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.listWorkspaces",
		input: { limit: 100, cursor: null },
	});
}

const createdInvitation = z.object({ id: z.string() });

async function inviteInto(
	harness: OperationHarness,
	workspace: string,
): Promise<string> {
	const invited = await harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.createInvitation",
		input: { workspace, role: "viewer", validDays: 7 },
	});
	if (!invited.ok) throw new Error("the invitation was not created");
	return createdInvitation.parse(invited.output).id;
}

function listInvitationsOf(harness: OperationHarness) {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.listInvitations",
		input: { limit: 100, cursor: null },
	});
}

function revokeInvitation(harness: OperationHarness, invitation: string) {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.revokeInvitation",
		input: { id: invitation },
	});
}

const revocationRow = z.array(z.object({ revoked_at: z.date().nullable() }));

async function revocationOf(
	harness: OperationHarness,
	invitation: string,
): Promise<z.infer<typeof revocationRow>> {
	return revocationRow.parse(
		await harness.sql`
			SELECT revoked_at FROM core.invitations WHERE id = ${invitation}`,
	);
}

function readEntriesIn(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
) {
	return harness.call({
		actor,
		workspace,
		operation: "acme/ledger.readEntries",
		input: {},
	});
}

describe("deleting a workspace", () => {
	test("hides it at once from its members, as if it did not exist", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		await deleteWorkspace(harness, ADMIN, workspace);

		expect(await listWorkspacesOf(harness, ALICE)).toEqual({
			ok: true,
			output: { workspaces: [], nextCursor: null },
		});
		expect(await readEntriesIn(harness, ALICE, workspace)).toMatchObject({
			ok: false,
			failure: { code: "workspace_not_found", kind: "not_found" },
		});
	});

	test("hides it from the instance admin as well, who can no longer grant a membership in it", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		const granted = await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.grantMembership",
			input: { actor: ALICE, role: "viewer" },
		});

		expect(granted).toMatchObject({
			ok: false,
			failure: { code: "workspace_not_found", kind: "not_found" },
		});
	});

	test("answers when the deleted workspace can be restored until", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		const deleted = await deleteWorkspace(harness, ADMIN, workspace);

		expect(deleted).toEqual({
			ok: true,
			output: {
				id: workspace,
				name: "Accounts",
				deletedAt: "2026-11-26T08:00:00.000Z",
				restorableUntil: "2026-12-26T08:00:00.000Z",
			},
		});
	});

	test("keeps the time of the first deletion when the workspace is deleted again", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = new Date("2026-11-27T08:00:00.000Z");

		const again = await deleteWorkspace(harness, ADMIN, workspace);

		expect(again).toMatchObject({
			ok: true,
			output: { deletedAt: "2026-11-26T08:00:00.000Z" },
		});
	});

	test("rejects a workspace that does not exist", async () => {
		const harness = await startLedger({ now: DELETED_AT });

		const deleted = await deleteWorkspace(
			harness,
			ADMIN,
			"00000000-0000-4000-9000-0000000000ff",
		);

		expect(deleted).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
	});

	test("is refused to an owner of the workspace who is no instance admin, and the workspace stays visible", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const deleted = await deleteWorkspace(harness, ALICE, workspace);

		expect(deleted).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [{ id: workspace }] },
		});
	});

	test("leaves an audit entry naming the instance admin and the workspace", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		await deleteWorkspace(harness, ADMIN, workspace);

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: ADMIN,
						operation: "core.deleteWorkspace",
						result: "succeeded",
						workspace,
					},
				],
			},
		});
	});

	test("lets no invitation into it be created", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		const invited = await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.createInvitation",
			input: { workspace, role: "viewer", validDays: 7 },
		});

		expect(invited).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
	});
	test("hides its invitations from the list of invitations, and lists those of other workspaces on", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const deleted = await harness.createWorkspace("Accounts", []);
		const kept = await harness.createWorkspace("Payroll", []);
		const keptInvitation = await inviteInto(harness, kept);
		await inviteInto(harness, deleted);
		await deleteWorkspace(harness, ADMIN, deleted);

		const listed = await listInvitationsOf(harness);

		expect(listed).toMatchObject({
			ok: true,
			output: {
				invitations: [{ id: keptInvitation, workspace: kept }],
				nextCursor: null,
			},
		});
	});

	test("lets none of its invitations be revoked, as if the invitation did not exist", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		const invitation = await inviteInto(harness, workspace);
		await deleteWorkspace(harness, ADMIN, workspace);

		const revoked = await revokeInvitation(harness, invitation);

		expect(revoked).toMatchObject({
			ok: false,
			failure: { code: "core.invitation_not_found", kind: "not_found" },
		});
		expect(await revocationOf(harness, invitation)).toEqual([
			{ revoked_at: null },
		]);
	});
});

describe("restoring a deleted workspace", () => {
	test("shows it to its members again, with their roles, until the last moment of the trash period", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = LAST_RESTORABLE_AT;

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toEqual({
			ok: true,
			output: { id: workspace, name: "Accounts" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toEqual({
			ok: true,
			output: {
				workspaces: [{ id: workspace, name: "Accounts", role: "editor" }],
				nextCursor: null,
			},
		});
		expect(await readEntriesIn(harness, ALICE, workspace)).toEqual({
			ok: true,
			output: { read: true },
		});
	});

	test("lists its invitations again and lets them be revoked", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		const invitation = await inviteInto(harness, workspace);
		await deleteWorkspace(harness, ADMIN, workspace);
		await revokeInvitation(harness, invitation);

		await restoreWorkspace(harness, ADMIN, workspace);

		expect(await listInvitationsOf(harness)).toMatchObject({
			ok: true,
			output: {
				invitations: [{ id: invitation, workspace, revokedAt: null }],
			},
		});
		expect(await revokeInvitation(harness, invitation)).toEqual({
			ok: true,
			output: {
				id: invitation,
				workspace,
				role: "viewer",
				revokedAt: DELETED_AT.toISOString(),
			},
		});
	});

	test("is no longer possible once the trash period has ended", async () => {
		const clock = { now: DELETED_AT };
		const harness = await startLedger(clock);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = TRASH_PERIOD_ENDED_AT;

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toMatchObject({
			ok: false,
			failure: { code: "core.workspace_not_found", kind: "not_found" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [] },
		});
	});

	test("answers a workspace that was never deleted as it is", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);

		const restored = await restoreWorkspace(harness, ADMIN, workspace);

		expect(restored).toEqual({
			ok: true,
			output: { id: workspace, name: "Accounts" },
		});
	});

	test("is refused to an actor who is no instance admin", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await deleteWorkspace(harness, ADMIN, workspace);

		const restored = await restoreWorkspace(harness, ALICE, workspace);

		expect(restored).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
		expect(await listWorkspacesOf(harness, ALICE)).toMatchObject({
			output: { workspaces: [] },
		});
	});

	test("leaves an audit entry naming the instance admin and the workspace", async () => {
		const harness = await startLedger({ now: DELETED_AT });
		const workspace = await harness.createWorkspace("Accounts", []);
		await deleteWorkspace(harness, ADMIN, workspace);

		await restoreWorkspace(harness, ADMIN, workspace);

		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{
						actor: ADMIN,
						operation: "core.restoreWorkspace",
						result: "succeeded",
						workspace,
					},
					{ operation: "core.deleteWorkspace", workspace },
				],
			},
		});
	});
});

const entryRecorded = defineEvent({
	plugin: "acme/journal",
	name: "EntryRecorded",
	version: 1,
	payload: z.object({ title: z.string() }),
});

type Journal = { posted: string[]; received: string[] };

function journal(recorded: Journal): PluginPackage {
	const postEntry = defineJob({
		name: "postEntry",
		payload: z.object({ title: z.string() }),
		maxAttempts: 3,
		run: async (job) => {
			recorded.posted.push(job.payload.title);
		},
	});
	return {
		packageName: "@workbench/plugin-journal",
		pluginId: "acme/journal",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/journal",
					capabilities: [eventSubscriptionCapability(entryRecorded)],
				},
				rights: [
					{
						name: "acme/journal.entry.write",
						defaultRoles: ["owner", "editor"],
					},
				],
				operations: [
					defineOperation({
						name: "recordEntry",
						kind: "mutation",
						target: "workspace",
						right: "acme/journal.entry.write",
						input: z.object({ title: z.string() }),
						output: z.object({}),
						execute: async ({ title }, ctx) => {
							await ctx.publish(entryRecorded, { title });
							await ctx.enqueue(postEntry, { title });
							return {};
						},
					}),
				],
				events: [entryRecorded],
				jobs: [postEntry],
				subscriptions: [
					defineEventSubscription({
						event: entryRecorded,
						handle: async (event) => {
							recorded.received.push(event.payload.title);
						},
					}),
				],
			}),
	};
}

const RESTORED_AT = new Date("2026-11-27T08:00:00.000Z");

async function startJournal(
	clock: Clock,
	recorded: Journal,
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [journal(recorded)],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

async function recordEntryIn(
	harness: OperationHarness,
	workspace: string,
	title: string,
): Promise<void> {
	const recordedEntry = await harness.call({
		actor: ALICE,
		workspace,
		operation: "acme/journal.recordEntry",
		input: { title },
	});
	if (!recordedEntry.ok)
		throw new Error(`recording failed: ${recordedEntry.failure.code}`);
}

const jobRows = z.array(z.object({ state: z.string(), attempts: z.number() }));

const deliveryRows = z.array(
	z.object({ attempts: z.number(), dead_lettered: z.boolean() }),
);

describe("the jobs and event deliveries of a deleted workspace", () => {
	test("wait in the trash without an attempt, and a job runs once the workspace is restored", async () => {
		const clock = { now: DELETED_AT };
		const recorded: Journal = { posted: [], received: [] };
		const harness = await startJournal(clock, recorded);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		await recordEntryIn(harness, workspace, "rent");
		await deleteWorkspace(harness, ADMIN, workspace);
		clock.now = RESTORED_AT;
		await harness.runJobs();
		const waiting = jobRows.parse(
			await harness.sql`SELECT state, attempts FROM core.jobs WHERE workspace_id = ${workspace}`,
		);
		await restoreWorkspace(harness, ADMIN, workspace);

		await harness.runJobs();

		expect(waiting).toEqual([{ state: "pending", attempts: 0 }]);
		expect(recorded.posted).toEqual(["rent"]);
	});

	test("wait in the trash without an attempt, and an event is delivered once the workspace is restored", async () => {
		const clock = { now: DELETED_AT };
		const recorded: Journal = { posted: [], received: [] };
		const harness = await startJournal(clock, recorded);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		const other = await harness.createWorkspace("Payroll", [
			{ actor: ALICE, role: "editor" },
		]);
		await recordEntryIn(harness, workspace, "rent");
		await deleteWorkspace(harness, ADMIN, workspace);
		await recordEntryIn(harness, other, "wages");
		clock.now = RESTORED_AT;
		await harness.deliverEvents();
		const receivedInTheTrash = [...recorded.received];
		const waiting = deliveryRows.parse(
			await harness.sql`
				SELECT d.attempts, d.dead_lettered_at IS NOT NULL AS dead_lettered
				FROM core.event_deliveries d
				JOIN core.events e ON e.id = d.event_id
				WHERE e.workspace_id = ${workspace}`,
		);
		await restoreWorkspace(harness, ADMIN, workspace);

		await harness.deliverEvents();

		expect(receivedInTheTrash).toEqual(["wages"]);
		expect(waiting).toEqual([{ attempts: 0, dead_lettered: false }]);
		expect(recorded.received).toEqual(["wages", "rent"]);
	});
});

type Gate = {
	readonly reached: Promise<number>;
	reach(backend: number): void;
	readonly released: Promise<void>;
	release(): void;
};

function gate(): Gate {
	const reached = Promise.withResolvers<number>();
	const released = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		reach: reached.resolve,
		released: released.promise,
		release: released.resolve,
	};
}

const backendRow = z.tuple([z.object({ backend: z.number() })]);

function gatedLedger(entered: Gate): PluginPackage {
	return {
		packageName: "@workbench/plugin-ledger",
		pluginId: "acme/ledger",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name: "acme/ledger" },
				rights: [
					{
						name: "acme/ledger.entry.write",
						defaultRoles: ["owner", "editor"],
					},
				],
				operations: [
					defineOperation({
						name: "bookEntry",
						kind: "mutation",
						target: "workspace",
						right: "acme/ledger.entry.write",
						input: z.object({}),
						output: z.object({ booked: z.boolean() }),
						execute: async (_input, ctx) => {
							const [{ backend }] = backendRow.parse(
								await ctx.sql`SELECT pg_backend_pid() AS backend`,
							);
							entered.reach(backend);
							await entered.released;
							return { booked: true };
						},
					}),
				],
			}),
	};
}

const blockedRow = z.tuple([z.object({ blocked: z.number() })]);

async function untilBlockingAnotherBackend(
	harness: OperationHarness,
	backend: number,
	stop: AbortSignal,
): Promise<void> {
	while (!stop.aborted) {
		const [{ blocked }] = blockedRow.parse(
			await harness.sql`
				SELECT count(*)::integer AS blocked FROM pg_stat_activity
				WHERE ${backend}::integer = ANY(pg_blocking_pids(pid))`,
		);
		if (blocked > 0) return;
	}
}

function tickingClock(): () => Date {
	let ticks = 0;
	return () => new Date(DELETED_AT.getTime() + ticks++);
}

describe("deleting a workspace while a mutation in it is in flight", () => {
	test("waits until the mutation has committed", async () => {
		const entered = gate();
		const harness = await startOperationHarness({
			plugins: [gatedLedger(entered)],
			instanceAdmins: [ADMIN],
			now: tickingClock(),
			connections: 4,
		});
		harnesses.push(harness);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "editor" },
		]);
		const booking = harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.bookEntry",
			input: {},
		});
		const bookingBackend = await entered.reached;
		const stop = new AbortController();

		const deleting = deleteWorkspace(harness, ADMIN, workspace);
		const first = await Promise.race([
			deleting.then(() => "deleted" as const),
			untilBlockingAnotherBackend(harness, bookingBackend, stop.signal).then(
				() => "blocked by the mutation" as const,
			),
		]);
		stop.abort();
		entered.release();

		expect(first).toBe("blocked by the mutation");
		expect(await booking).toEqual({ ok: true, output: { booked: true } });
		expect(await deleting).toMatchObject({ ok: true });
		expect(await instanceAuditOf(harness)).toMatchObject({
			ok: true,
			output: {
				entries: [
					{ operation: "core.deleteWorkspace", workspace },
					{ operation: "acme/ledger.bookEntry", workspace },
				],
			},
		});
	});
});
