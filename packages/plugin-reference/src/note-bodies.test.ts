import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type OperationHarness,
	pluginPackageAt,
	startOperationHarness,
} from "@workbench/core/testing";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import * as Y from "yjs";
import { z } from "zod";
import {
	NOTE_BODY_TEXT,
	NOTE_OBJECT_TYPE,
	REFERENCE_PLUGIN,
} from "./contract/index.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-000000000b0b"),
};

const CAROL: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-0000000ca201"),
};

const DAVE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000da5e"),
};

const createdNote = z.object({
	ok: z.literal(true),
	output: z.object({ id: z.string() }),
});

const noteBodies = z.array(z.object({ body: z.string() }));

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

type Team = {
	readonly harness: OperationHarness;
	readonly workspace: string;
	readonly noteId: string;
};

async function startTeamWithNote(): Promise<Team> {
	harness = await startOperationHarness({
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	await harness.createUser({ id: CAROL.id, name: "carol" });
	await harness.createUser({ id: DAVE.id, name: "dave" });
	const workspace = await harness.createWorkspace("Team", [
		{ actor: ALICE, role: "editor" },
		{ actor: BOB, role: "editor" },
		{ actor: DAVE, role: "viewer" },
	]);
	const created = await harness.call({
		actor: ALICE,
		workspace,
		operation: `${REFERENCE_PLUGIN}.createNote`,
		input: { title: "Plan" },
	});
	return { harness, workspace, noteId: createdNote.parse(created).output.id };
}

function noteObject(noteId: string) {
	return { plugin: REFERENCE_PLUGIN, type: NOTE_OBJECT_TYPE, id: noteId };
}

async function bodyOf(harness: OperationHarness, noteId: string) {
	const rows = await harness.sql`
		SELECT body FROM plugin_workbench__reference.notes WHERE id = ${noteId}`;
	return noteBodies.parse(rows).map(({ body }) => body);
}

describe("the body of a note", () => {
	test("brings two members typing into it at the same time to the same text", async () => {
		const { harness, workspace, noteId } = await startTeamWithNote();
		const aliceClient = harness.connectClient(ALICE);
		const alice = await aliceClient.openDocument(workspace, noteObject(noteId));
		const bobClient = harness.connectClient(BOB);
		const bob = await bobClient.openDocument(workspace, noteObject(noteId));

		alice.doc.getText(NOTE_BODY_TEXT).insert(0, "Hello");
		bob.doc.getText(NOTE_BODY_TEXT).insert(0, "World");
		await aliceClient.next();
		await bobClient.next();

		expect(bob.doc.getText(NOTE_BODY_TEXT).toString()).toHaveLength(10);
		expect(alice.doc.getText(NOTE_BODY_TEXT).toString()).toBe(
			bob.doc.getText(NOTE_BODY_TEXT).toString(),
		);
	});

	test("is projected into the notes of the plugin once the edits are delivered as events", async () => {
		const { harness, workspace, noteId } = await startTeamWithNote();
		const aliceClient = harness.connectClient(ALICE);
		const alice = await aliceClient.openDocument(workspace, noteObject(noteId));
		const bobClient = harness.connectClient(BOB);
		const bob = await bobClient.openDocument(workspace, noteObject(noteId));
		alice.doc.getText(NOTE_BODY_TEXT).insert(0, "Buy milk");
		await bobClient.next();
		bob.doc.getText(NOTE_BODY_TEXT).insert(8, " and bread");
		await bobClient.settled();
		await aliceClient.settled();

		await harness.deliverEvents();

		expect(await bodyOf(harness, noteId)).toEqual(["Buy milk and bread"]);
	});

	test("is opened read-only for a viewer, whose role grants note.read but not note.edit, and refuses an edit the viewer sends anyway", async () => {
		const { harness, workspace, noteId } = await startTeamWithNote();
		const aliceClient = harness.connectClient(ALICE);
		const alice = await aliceClient.openDocument(workspace, noteObject(noteId));
		const daveClient = harness.connectClient(DAVE);
		const dave = await daveClient.openDocument(workspace, noteObject(noteId));
		alice.doc.getText(NOTE_BODY_TEXT).insert(0, "Agenda");
		await daveClient.next();
		dave.doc.getText(NOTE_BODY_TEXT).insert(0, "Hijacked ");

		dave.sendEdit(Y.encodeStateAsUpdate(dave.doc));
		await daveClient.settled();
		await harness.deliverEvents();

		expect(dave.frame).toMatchObject({
			type: "document_opened",
			editable: false,
		});
		expect(await bodyOf(harness, noteId)).toEqual(["Agenda"]);
		expect(await daveClient.next()).toEqual({
			type: "document_refused",
			workspace,
			object: noteObject(noteId),
			reason: "missing_right",
		});
	});

	test("is refused to a user who is no member of the workspace", async () => {
		const { harness, workspace, noteId } = await startTeamWithNote();

		const carol = await harness
			.connectClient(CAROL)
			.openDocument(workspace, noteObject(noteId));

		expect(carol.frame).toEqual({
			type: "document_refused",
			workspace,
			object: noteObject(noteId),
			reason: "workspace_not_found",
		});
	});
});
