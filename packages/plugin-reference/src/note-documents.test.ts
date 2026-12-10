import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type OperationHarness,
	type OperationHarnessOptions,
	type OperationResult,
	pluginPackageAt,
	type ServerFrame,
	startOperationHarness,
} from "@workbench/core/testing";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import {
	NOTE_BODY_TEXT,
	NOTE_OBJECT_TYPE,
	REFERENCE_PLUGIN,
} from "./contract/index.ts";

const OWEN: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-0000000000e1"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const BIND_NOTE_DOCUMENTS = `${REFERENCE_PLUGIN}.bindNoteDocuments`;

const OLD_NOTE_CREATED_AT = new Date("2026-01-05T09:00:00.000Z");

const BACKFILL_STARTED_AT = new Date("2026-03-02T08:00:00.000Z");

const BIND_REMAINING_NOTE_DOCUMENTS = `${REFERENCE_PLUGIN}.bindRemainingNoteDocuments`;

const noteBodies = z.array(z.object({ body: z.string() }));

const counted = z.array(z.object({ count: z.coerce.number() }));

const OPENED = expect.objectContaining({ type: "document_opened" });

const NOT_FOUND = expect.objectContaining({
	type: "document_refused",
	reason: "document_not_found",
});

const createdNote = z.object({
	ok: z.literal(true),
	output: z.object({ id: z.string() }),
});

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

type Team = {
	readonly harness: OperationHarness;
	readonly workspace: string;
};

async function startTeam(
	options: Pick<OperationHarnessOptions, "connections" | "now"> = {},
): Promise<Team> {
	harness = await startOperationHarness({
		...options,
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
	});
	await harness.createUser({ id: OWEN.id, name: "owen" });
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await harness.createWorkspace("Team", [
		{ actor: OWEN, role: "owner" },
		{ actor: ALICE, role: "editor" },
	]);
	return { harness, workspace };
}

function oldNoteId(index: number): string {
	return `00000000-0000-4000-9000-${index.toString().padStart(12, "0")}`;
}

async function insertOldNotes(
	harness: OperationHarness,
	workspace: string,
	numbers: { readonly from: number; readonly to: number },
): Promise<void> {
	await harness.sql`
		INSERT INTO plugin_workbench__reference.notes (id, workspace_id, title, created_at)
		SELECT ('00000000-0000-4000-9000-' || lpad(n::text, 12, '0'))::uuid,
			${workspace}, 'Old note ' || n, ${OLD_NOTE_CREATED_AT}
		FROM generate_series(${numbers.from}::int, ${numbers.to}::int) AS n`;
}

function noteObject(noteId: string) {
	return { plugin: REFERENCE_PLUGIN, type: NOTE_OBJECT_TYPE, id: noteId };
}

async function bodyOf(harness: OperationHarness, noteId: string) {
	const rows = await harness.sql`
		SELECT body FROM plugin_workbench__reference.notes WHERE id = ${noteId}`;
	return noteBodies.parse(rows).map(({ body }) => body);
}

async function documentFramesOf(
	harness: OperationHarness,
	workspace: string,
	noteNumbers: readonly number[],
): Promise<ServerFrame[]> {
	const client = harness.connectClient(OWEN);
	const frames: ServerFrame[] = [];
	for (const number of noteNumbers) {
		const opened = await client.openDocument(
			workspace,
			noteObject(oldNoteId(number)),
		);
		frames.push(opened.frame);
	}
	return frames;
}

function searchObjectsAsOwner(
	harness: OperationHarness,
	workspace: string,
	query: string,
): Promise<OperationResult> {
	return harness.call({
		actor: OWEN,
		workspace,
		operation: "core.searchObjects",
		input: { query, limit: 100, cursor: null },
	});
}

async function notesWithoutDocumentIn(
	harness: OperationHarness,
	workspace: string,
): Promise<number> {
	const rows = await harness.sql`
		SELECT count(*) FROM plugin_workbench__reference.notes
		WHERE workspace_id = ${workspace} AND NOT has_document`;
	const [row] = counted.parse(rows);
	return row?.count ?? 0;
}

function tickingClock(start: Date): () => Date {
	let ticks = 0;
	return () => new Date(start.getTime() + ticks++);
}

async function redeliverBackfillJobs(harness: OperationHarness): Promise<void> {
	await harness.sql`
		UPDATE core.jobs SET state = 'pending', settled_at = NULL,
			next_attempt_at = ${BACKFILL_STARTED_AT}
		WHERE name = ${BIND_REMAINING_NOTE_DOCUMENTS}`;
}

async function backfillJobsIn(harness: OperationHarness) {
	return harness.sql`
		SELECT state FROM core.jobs WHERE name = ${BIND_REMAINING_NOTE_DOCUMENTS}`;
}

function bindNoteDocumentsAsOwner(
	harness: OperationHarness,
	workspace: string,
): Promise<OperationResult> {
	return harness.call({
		actor: OWEN,
		workspace,
		operation: BIND_NOTE_DOCUMENTS,
		input: {},
	});
}

async function createNoteAsAlice(
	harness: OperationHarness,
	workspace: string,
): Promise<string> {
	const created = await harness.call({
		actor: ALICE,
		workspace,
		operation: `${REFERENCE_PLUGIN}.createNote`,
		input: { title: "Plan" },
	});
	return createdNote.parse(created).output.id;
}

describe("binding documents to the notes of a workspace", () => {
	test("lets a member edit an old note that had no document, and projects its body", async () => {
		const { harness, workspace } = await startTeam();
		const noteId = oldNoteId(1);
		await insertOldNotes(harness, workspace, { from: 1, to: 1 });
		await bindNoteDocumentsAsOwner(harness, workspace);
		await harness.runJobs();
		const aliceClient = harness.connectClient(ALICE);

		const alice = await aliceClient.openDocument(workspace, noteObject(noteId));
		alice.doc.getText(NOTE_BODY_TEXT).insert(0, "Written before");
		await aliceClient.settled();
		await harness.deliverEvents();

		expect(alice.frame).toMatchObject({
			type: "document_opened",
			editable: true,
		});
		expect(await bodyOf(harness, noteId)).toEqual(["Written before"]);
	});

	test("binds a document to every note without one, in as many batches as it takes", async () => {
		const { harness, workspace } = await startTeam();
		await insertOldNotes(harness, workspace, { from: 1, to: 250 });

		await bindNoteDocumentsAsOwner(harness, workspace);
		await harness.runJobs();

		expect(
			await documentFramesOf(harness, workspace, [1, 100, 101, 200, 201, 250]),
		).toEqual([OPENED, OPENED, OPENED, OPENED, OPENED, OPENED]);
		expect(await notesWithoutDocumentIn(harness, workspace)).toBe(0);
	});

	test("binds nothing again once every note has a document, and keeps what members wrote", async () => {
		const { harness, workspace } = await startTeam();
		const noteId = oldNoteId(1);
		await insertOldNotes(harness, workspace, { from: 1, to: 1 });
		await bindNoteDocumentsAsOwner(harness, workspace);
		const aliceClient = harness.connectClient(ALICE);
		const written = await aliceClient.openDocument(
			workspace,
			noteObject(noteId),
		);
		written.doc.getText(NOTE_BODY_TEXT).insert(0, "Keep me");
		await aliceClient.settled();
		written.close();

		const again = await bindNoteDocumentsAsOwner(harness, workspace);
		await harness.runJobs();
		const reopened = await harness
			.connectClient(ALICE)
			.openDocument(workspace, noteObject(noteId));

		expect(again).toEqual({
			ok: true,
			output: { bound: 0, continuing: false },
		});
		expect(reopened.doc.getText(NOTE_BODY_TEXT).toString()).toBe("Keep me");
	});

	test("splits the notes between two calls at the same time, binding each note once", async () => {
		const { harness, workspace } = await startTeam({ connections: 4 });
		await insertOldNotes(harness, workspace, { from: 1, to: 150 });

		const calls = await Promise.all([
			bindNoteDocumentsAsOwner(harness, workspace),
			bindNoteDocumentsAsOwner(harness, workspace),
		]);

		expect(calls).toContainEqual({
			ok: true,
			output: { bound: 100, continuing: true },
		});
		expect(calls).toContainEqual({
			ok: true,
			output: { bound: 50, continuing: false },
		});
		expect(await notesWithoutDocumentIn(harness, workspace)).toBe(0);
		expect(
			await documentFramesOf(harness, workspace, [1, 100, 101, 150]),
		).toEqual([OPENED, OPENED, OPENED, OPENED]);
	});

	test("binds nothing when a finished backfill job runs again, and keeps what members wrote", async () => {
		const { harness, workspace } = await startTeam({
			now: tickingClock(BACKFILL_STARTED_AT),
		});
		const noteId = oldNoteId(1);
		await insertOldNotes(harness, workspace, { from: 1, to: 150 });
		await bindNoteDocumentsAsOwner(harness, workspace);
		await harness.runJobs();
		const aliceClient = harness.connectClient(ALICE);
		const written = await aliceClient.openDocument(
			workspace,
			noteObject(noteId),
		);
		written.doc.getText(NOTE_BODY_TEXT).insert(0, "Keep me");
		await aliceClient.settled();
		written.close();
		await redeliverBackfillJobs(harness);

		await harness.runJobs();
		const reopened = await harness
			.connectClient(ALICE)
			.openDocument(workspace, noteObject(noteId));

		expect(await backfillJobsIn(harness)).toEqual([{ state: "completed" }]);
		expect(await documentFramesOf(harness, workspace, [100, 101, 150])).toEqual(
			[OPENED, OPENED, OPENED],
		);
		expect(reopened.doc.getText(NOTE_BODY_TEXT).toString()).toBe("Keep me");
	});

	test("binds nothing for a note created with its document", async () => {
		const { harness, workspace } = await startTeam();
		await createNoteAsAlice(harness, workspace);

		const bound = await bindNoteDocumentsAsOwner(harness, workspace);

		expect(bound).toEqual({
			ok: true,
			output: { bound: 0, continuing: false },
		});
	});

	test("binds a note again that has a document but is not marked so, and keeps what members wrote", async () => {
		const { harness, workspace } = await startTeam();
		const noteId = await createNoteAsAlice(harness, workspace);
		const aliceClient = harness.connectClient(ALICE);
		const written = await aliceClient.openDocument(
			workspace,
			noteObject(noteId),
		);
		written.doc.getText(NOTE_BODY_TEXT).insert(0, "Written in between");
		await aliceClient.settled();
		written.close();
		await harness.sql`
			UPDATE plugin_workbench__reference.notes SET has_document = false
			WHERE id = ${noteId}`;

		const bound = await bindNoteDocumentsAsOwner(harness, workspace);
		const reopened = await harness
			.connectClient(ALICE)
			.openDocument(workspace, noteObject(noteId));

		expect(bound).toEqual({
			ok: true,
			output: { bound: 1, continuing: false },
		});
		expect(reopened.doc.getText(NOTE_BODY_TEXT).toString()).toBe(
			"Written in between",
		);
	});

	test("binds a document to an old note whose title is only blank, and to the notes after it", async () => {
		const { harness, workspace } = await startTeam();
		await harness.sql`
			INSERT INTO plugin_workbench__reference.notes (id, workspace_id, title, created_at)
			VALUES (${oldNoteId(1)}, ${workspace}, '   ', ${OLD_NOTE_CREATED_AT})`;
		await insertOldNotes(harness, workspace, { from: 2, to: 2 });

		const bound = await bindNoteDocumentsAsOwner(harness, workspace);

		expect(bound).toEqual({
			ok: true,
			output: { bound: 2, continuing: false },
		});
		expect(await documentFramesOf(harness, workspace, [1, 2])).toEqual([
			OPENED,
			OPENED,
		]);
	});

	test("refuses an editor, whose role lacks the right to bind documents", async () => {
		const { harness, workspace } = await startTeam();
		await insertOldNotes(harness, workspace, { from: 1, to: 1 });

		const refused = await harness.call({
			actor: ALICE,
			workspace,
			operation: BIND_NOTE_DOCUMENTS,
			input: {},
		});
		await harness.runJobs();

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "missing_right", kind: "forbidden" },
		});
		expect(await documentFramesOf(harness, workspace, [1])).toEqual([
			NOT_FOUND,
		]);
	});

	test("leaves the notes of other workspaces without a document", async () => {
		const { harness, workspace } = await startTeam();
		const other = await harness.createWorkspace("Other", [
			{ actor: OWEN, role: "owner" },
		]);
		await insertOldNotes(harness, workspace, { from: 1, to: 150 });
		await insertOldNotes(harness, other, { from: 151, to: 160 });

		await bindNoteDocumentsAsOwner(harness, workspace);
		await harness.runJobs();

		expect(await notesWithoutDocumentIn(harness, other)).toBe(10);
		expect(await documentFramesOf(harness, other, [151, 160])).toEqual([
			NOT_FOUND,
			NOT_FOUND,
		]);
		expect(await searchObjectsAsOwner(harness, other, "Old note")).toEqual({
			ok: true,
			output: { objects: [], nextCursor: null },
		});
	});
});
