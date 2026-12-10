import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type OperationHarness,
	pluginPackageAt,
	startOperationHarness,
} from "@workbench/core/testing";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const DELETED_AT = new Date("2026-11-26T08:00:00.000Z");

const AFTER_THE_TRASH_PERIOD = new Date("2026-12-26T08:10:00.000Z");

type Clock = { now: Date };

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

async function startReference(clock: Clock): Promise<OperationHarness> {
	harness = await startOperationHarness({
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

async function createNotes(
	started: OperationHarness,
	workspace: string,
	titles: readonly string[],
): Promise<void> {
	for (const title of titles) {
		const created = await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title },
		});
		if (!created.ok)
			throw new Error(`creating failed: ${created.failure.code}`);
	}
}

async function deleteAndPurge(
	started: OperationHarness,
	clock: Clock,
	workspace: string,
): Promise<void> {
	const deleted = await started.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.deleteWorkspace",
		input: { workspace },
	});
	if (!deleted.ok) throw new Error(`deleting failed: ${deleted.failure.code}`);
	await started.runJobs();
	clock.now = AFTER_THE_TRASH_PERIOD;
	await started.runJobs();
}

const noteCount = z.tuple([z.object({ notes: z.number() })]);

async function notesStoredIn(
	started: OperationHarness,
	workspace: string,
): Promise<number> {
	const [row] = noteCount.parse(
		await started.sql`
			SELECT count(*)::integer AS notes FROM plugin_workbench__reference.notes
			WHERE workspace_id = ${workspace}`,
	);
	return row.notes;
}

function listNotes(started: OperationHarness, workspace: string) {
	return started.call({
		actor: ALICE,
		workspace,
		operation: "workbench/reference.listNotes",
		input: { limit: 100 },
	});
}

describe("the notes of a deleted workspace", () => {
	test("are removed once the workspace is purged, while the notes of other workspaces stay", async () => {
		const clock = { now: DELETED_AT };
		const started = await startReference(clock);
		const deleted = await started.createWorkspace("Deleted", [
			{ actor: ALICE, role: "editor" },
		]);
		const kept = await started.createWorkspace("Kept", [
			{ actor: ALICE, role: "editor" },
		]);
		await createNotes(started, deleted, ["Draft", "Ideas"]);
		await createNotes(started, kept, ["Plan"]);
		await deleteAndPurge(started, clock, deleted);

		await started.deliverEvents();

		expect(await notesStoredIn(started, deleted)).toBe(0);
		expect(await listNotes(started, kept)).toMatchObject({
			ok: true,
			output: { notes: [{ title: "Plan" }] },
		});
	});

	test("stay removed when WorkspaceDeleted is delivered again, and the repeated delivery succeeds", async () => {
		const clock = { now: DELETED_AT };
		const started = await startReference(clock);
		const deleted = await started.createWorkspace("Deleted", [
			{ actor: ALICE, role: "editor" },
		]);
		const kept = await started.createWorkspace("Kept", [
			{ actor: ALICE, role: "editor" },
		]);
		await createNotes(started, deleted, ["Draft"]);
		await createNotes(started, kept, ["Plan"]);
		await deleteAndPurge(started, clock, deleted);
		await started.deliverEvents();

		await started.redeliverEvents();

		expect(await notesStoredIn(started, deleted)).toBe(0);
		expect(await listNotes(started, kept)).toMatchObject({
			ok: true,
			output: { notes: [{ title: "Plan" }] },
		});
		expect(
			started.logEntries.filter(
				(entry) =>
					entry.event === "core.WorkspaceDeleted" &&
					entry.subscriber === "workbench/reference",
			),
		).toEqual([
			expect.objectContaining({ message: "event delivered" }),
			expect.objectContaining({ message: "event delivered" }),
		]);
	});
});
