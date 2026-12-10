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

async function startTasks(clock: Clock): Promise<OperationHarness> {
	harness = await startOperationHarness({
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
		instanceAdmins: [ADMIN],
		now: () => clock.now,
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

async function createTasks(
	started: OperationHarness,
	workspace: string,
	titles: readonly string[],
): Promise<void> {
	for (const title of titles) {
		const created = await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/tasks.createTask",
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

const taskTitles = z.array(z.object({ title: z.string() }));

async function tasksStoredIn(
	started: OperationHarness,
	workspace: string,
): Promise<readonly string[]> {
	const rows = taskTitles.parse(
		await started.sql`
			SELECT title FROM plugin_workbench__tasks.tasks
			WHERE workspace_id = ${workspace}
			ORDER BY title`,
	);
	return rows.map(({ title }) => title);
}

describe("the tasks of a deleted workspace", () => {
	test("are removed once the workspace is purged, while the tasks of other workspaces stay", async () => {
		const clock = { now: DELETED_AT };
		const started = await startTasks(clock);
		const deleted = await started.createWorkspace("Deleted", [
			{ actor: ALICE, role: "editor" },
		]);
		const kept = await started.createWorkspace("Kept", [
			{ actor: ALICE, role: "editor" },
		]);
		await createTasks(started, deleted, ["Send the minutes", "Book a room"]);
		await createTasks(started, kept, ["Plan the sprint"]);
		await deleteAndPurge(started, clock, deleted);

		await started.deliverEvents();

		expect(await tasksStoredIn(started, deleted)).toEqual([]);
		expect(await tasksStoredIn(started, kept)).toEqual(["Plan the sprint"]);
	});

	test("stay removed when WorkspaceDeleted is delivered again, and the repeated delivery succeeds", async () => {
		const clock = { now: DELETED_AT };
		const started = await startTasks(clock);
		const deleted = await started.createWorkspace("Deleted", [
			{ actor: ALICE, role: "editor" },
		]);
		const kept = await started.createWorkspace("Kept", [
			{ actor: ALICE, role: "editor" },
		]);
		await createTasks(started, deleted, ["Send the minutes"]);
		await createTasks(started, kept, ["Plan the sprint"]);
		await deleteAndPurge(started, clock, deleted);
		await started.deliverEvents();

		await started.redeliverEvents();

		expect(await tasksStoredIn(started, deleted)).toEqual([]);
		expect(await tasksStoredIn(started, kept)).toEqual(["Plan the sprint"]);
		expect(
			started.logEntries.filter(
				(entry) =>
					entry.event === "core.WorkspaceDeleted" &&
					entry.subscriber === "workbench/tasks",
			),
		).toEqual([
			expect.objectContaining({ message: "event delivered" }),
			expect.objectContaining({ message: "event delivered" }),
		]);
	});
});
