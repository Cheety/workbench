import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type OperationHarness,
	type OperationResult,
	pluginPackageAt,
	startOperationHarness,
} from "@workbench/core/testing";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import { DERIVED_FROM } from "./contract/index.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-000000000b0b"),
};

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

async function startTasksAndReference(): Promise<OperationHarness> {
	harness = await startOperationHarness({
		plugins: [
			await pluginPackageAt(join(import.meta.dir, "..")),
			await pluginPackageAt(
				join(import.meta.dir, "..", "..", "plugin-reference"),
			),
		],
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return harness;
}

function idOf(created: OperationResult): string {
	if (!created.ok)
		throw new Error(`the object was not created: ${created.failure.code}`);
	return z.object({ id: z.string() }).parse(created.output).id;
}

async function noteAndTask(
	started: OperationHarness,
	workspace: string,
): Promise<{ note: string; task: string }> {
	const note = idOf(
		await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Meeting minutes" },
		}),
	);
	const task = idOf(
		await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/tasks.createTask",
			input: { title: "Send the minutes" },
		}),
	);
	return { note, task };
}

function noteRef(id: string) {
	return { plugin: "workbench/reference", type: "note", id };
}

function taskRef(id: string) {
	return { plugin: "workbench/tasks", type: "task", id };
}

function backlinksOfNote(
	started: OperationHarness,
	workspace: string,
	note: string,
): Promise<OperationResult> {
	return started.call({
		actor: ALICE,
		workspace,
		operation: "core.listBacklinks",
		input: {
			object: noteRef(note),
			type: DERIVED_FROM,
			limit: 10,
			cursor: null,
		},
	});
}

describe("a task of the tasks plugin", () => {
	test("links to a note of the reference plugin as derived from it", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const { note, task } = await noteAndTask(started, workspace);

		const linked = await started.call({
			actor: ALICE,
			workspace,
			operation: "core.linkObjects",
			input: { from: taskRef(task), to: noteRef(note), type: DERIVED_FROM },
		});

		expect(linked).toMatchObject({ ok: true });
		expect(await backlinksOfNote(started, workspace, note)).toEqual({
			ok: true,
			output: {
				links: [
					{
						type: "workbench/tasks.derived-from",
						object: { ...taskRef(task), title: "Send the minutes" },
					},
				],
				nextCursor: null,
			},
		});
	});

	test("takes its links along when it is removed", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const { note, task } = await noteAndTask(started, workspace);
		const linked = await started.call({
			actor: ALICE,
			workspace,
			operation: "core.linkObjects",
			input: { from: taskRef(task), to: noteRef(note), type: DERIVED_FROM },
		});
		expect(linked).toMatchObject({ ok: true });

		const removed = await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/tasks.removeTask",
			input: { taskId: task },
		});

		expect(removed).toEqual({ ok: true, output: {} });
		expect(await backlinksOfNote(started, workspace, note)).toEqual({
			ok: true,
			output: { links: [], nextCursor: null },
		});
	});

	test("cannot be removed from another workspace", async () => {
		const started = await startTasksAndReference();
		const alpha = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const beta = await started.createWorkspace("Beta", [
			{ actor: ALICE, role: "owner" },
		]);
		const { task } = await noteAndTask(started, alpha);

		const refused = await started.call({
			actor: ALICE,
			workspace: beta,
			operation: "workbench/tasks.removeTask",
			input: { taskId: task },
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "object_not_found" },
		});
	});
});

describe("access to the tasks of the tasks plugin", () => {
	test("refuses a viewer who creates a task", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: BOB, role: "viewer" },
		]);

		const refused = await started.call({
			actor: BOB,
			workspace,
			operation: "workbench/tasks.createTask",
			input: { title: "Not mine to write" },
		});

		expect(refused).toEqual({
			ok: false,
			failure: expect.objectContaining({
				code: "missing_right",
				kind: "forbidden",
			}),
		});
	});

	test("refuses a viewer who removes a task and keeps the task", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		const { task } = await noteAndTask(started, workspace);

		const refused = await started.call({
			actor: BOB,
			workspace,
			operation: "workbench/tasks.removeTask",
			input: { taskId: task },
		});

		expect(refused).toEqual({
			ok: false,
			failure: expect.objectContaining({
				code: "missing_right",
				kind: "forbidden",
			}),
		});
		expect(
			await started.call({
				actor: ALICE,
				workspace,
				operation: "core.searchObjects",
				input: { query: "Send", limit: 10, cursor: null },
			}),
		).toMatchObject({
			ok: true,
			output: { objects: [{ ...taskRef(task), title: "Send the minutes" }] },
		});
	});
});

async function startTasksAlone(): Promise<OperationHarness> {
	harness = await startOperationHarness({
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

function suggestNoteTitle(
	started: OperationHarness,
	workspace: string,
	taskTitle: string,
): Promise<OperationResult> {
	return started.call({
		actor: ALICE,
		workspace,
		operation: "workbench/tasks.suggestNoteTitle",
		input: { taskTitle },
	});
}

describe("the tasks plugin beside the reference plugin", () => {
	test("suggests the title of a note on a task through the NoteTitles service of the reference plugin", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "viewer" },
		]);

		const suggested = await suggestNoteTitle(
			started,
			workspace,
			"  Send   the\tminutes ",
		);

		expect(suggested).toEqual({
			ok: true,
			output: { title: "Send the minutes" },
		});
	});

	test("adds a note template that the reference plugin lists", async () => {
		const started = await startTasksAndReference();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "viewer" },
		]);

		const listed = await started.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.listNoteTemplates",
			input: {},
		});

		expect(listed).toEqual({
			ok: true,
			output: {
				templates: [
					{ plugin: "workbench/tasks", key: "task-list", title: "Open tasks" },
				],
			},
		});
	});
});

describe("the tasks plugin without the reference plugin", () => {
	test("loads and drops its note template", async () => {
		const started = await startTasksAlone();

		expect(started.logEntries).toContainEqual(
			expect.objectContaining({
				message: "contribution dropped",
				plugin: "workbench/tasks",
				extensionPoint: "workbench/reference.noteTemplates",
				reason: "plugin_not_active",
			}),
		);
	});

	test("suggests no title of a note", async () => {
		const started = await startTasksAlone();
		const workspace = await started.createWorkspace("Alpha", [
			{ actor: ALICE, role: "viewer" },
		]);

		const suggested = await suggestNoteTitle(
			started,
			workspace,
			"Send the minutes",
		);

		expect(suggested).toEqual({ ok: true, output: { title: null } });
	});
});
