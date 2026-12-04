import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	defineEventSubscription,
	defineLinkType,
	defineOperation,
	definePlugin,
	defineRight,
	eventSubscriptionCapability,
	type PublishedEvent,
	workspaceDeleted,
} from "@workbench/sdk";
import { z } from "zod";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ADMIN: Actor = { kind: "service_account", id: "admin" };

const ALICE: Actor = {
	kind: "user",
	id: "00000000-0000-4000-9000-00000000a11c",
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
			audit_entries: 4,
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
