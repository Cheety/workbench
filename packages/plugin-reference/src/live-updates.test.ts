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
import { NOTES_CHANNEL, REFERENCE_PLUGIN } from "./contract/index.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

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

const NOTES = `${REFERENCE_PLUGIN}.${NOTES_CHANNEL}`;

const createdNote = z.object({
	ok: z.literal(true),
	output: z.object({ id: z.string() }),
});

function noteIdOf(result: OperationResult): string {
	return createdNote.parse(result).output.id;
}

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

type Team = {
	readonly harness: OperationHarness;
	readonly workspace: string;
};

async function startTeam(): Promise<Team> {
	harness = await startOperationHarness({
		plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
		instanceAdmins: [ADMIN],
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	await harness.createUser({ id: CAROL.id, name: "carol" });
	const workspace = await harness.createWorkspace("Team", [
		{ actor: ALICE, role: "editor" },
		{ actor: BOB, role: "viewer" },
	]);
	return { harness, workspace };
}

describe("the notes channel of a workspace", () => {
	test("tells a second client about a note another member creates", async () => {
		const { harness, workspace } = await startTeam();
		const alice = harness.connectClient(ALICE);
		const bob = harness.connectClient(BOB);
		await alice.subscribe(workspace, NOTES);
		await bob.subscribe(workspace, NOTES);

		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});

		const message = {
			type: "message" as const,
			workspace,
			channel: NOTES,
			payload: { noteId: noteIdOf(created) },
		};
		expect([await alice.next(), await bob.next()]).toEqual([message, message]);
	});

	test("tells the members about a renamed note", async () => {
		const { harness, workspace } = await startTeam();
		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});
		const noteId = noteIdOf(created);
		const bob = harness.connectClient(BOB);
		await bob.subscribe(workspace, NOTES);

		await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.renameNote",
			input: { noteId, title: "Plan B" },
		});

		expect(await bob.next()).toEqual({
			type: "message" as const,
			workspace,
			channel: NOTES,
			payload: { noteId },
		});
	});

	test("refuses a client of a user who is no member of the workspace", async () => {
		const { harness, workspace } = await startTeam();
		const carol = harness.connectClient(CAROL);

		const answer = await carol.subscribe(workspace, NOTES);

		expect(answer).toEqual({
			type: "refused",
			workspace,
			channel: NOTES,
			reason: "workspace_not_found",
		});
	});

	test("ends the subscription of a member whose membership the instance admin revokes", async () => {
		const { harness, workspace } = await startTeam();
		const bob = harness.connectClient(BOB);
		await bob.subscribe(workspace, NOTES);

		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.revokeMembership",
			input: { actor: BOB },
		});

		expect(await bob.next()).toEqual({
			type: "ended",
			workspace,
			channel: NOTES,
			reason: "access_revoked",
		});
	});
});

describe("the presence in a note of a workspace", () => {
	test("shows two clients in the same note to each other with cursor and selection", async () => {
		const { harness, workspace } = await startTeam();
		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});
		const note = {
			plugin: REFERENCE_PLUGIN,
			type: "note",
			id: noteIdOf(created),
		};
		const alice = harness.connectClient(ALICE);
		const bob = harness.connectClient(BOB);

		await alice.enter(workspace, note, {
			cursor: 1,
			selection: { start: 1, end: 1 },
		});
		const bobEntered = await bob.enter(workspace, note, {
			cursor: 4,
			selection: { start: 2, end: 4 },
		});
		const aliceSawBob = await alice.next();

		const bothPresent = {
			type: "presence" as const,
			workspace,
			object: note,
			present: [
				{ actor: ALICE, cursor: 1, selection: { start: 1, end: 1 } },
				{ actor: BOB, cursor: 4, selection: { start: 2, end: 4 } },
			],
		};
		expect([bobEntered, aliceSawBob]).toEqual([bothPresent, bothPresent]);
	});

	test("removes a client's presence when it leaves the note", async () => {
		const { harness, workspace } = await startTeam();
		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});
		const note = {
			plugin: REFERENCE_PLUGIN,
			type: "note",
			id: noteIdOf(created),
		};
		const alice = harness.connectClient(ALICE);
		const bob = harness.connectClient(BOB);
		await alice.enter(workspace, note, {
			cursor: 1,
			selection: { start: 1, end: 1 },
		});
		await bob.enter(workspace, note, {
			cursor: 2,
			selection: { start: 2, end: 2 },
		});
		await alice.next();

		bob.leave(workspace, note);

		expect(await alice.next()).toEqual({
			type: "presence",
			workspace,
			object: note,
			present: [{ actor: ALICE, cursor: 1, selection: { start: 1, end: 1 } }],
		});
	});

	test("refuses a client of a user who is no member of the workspace", async () => {
		const { harness, workspace } = await startTeam();
		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});
		const note = {
			plugin: REFERENCE_PLUGIN,
			type: "note",
			id: noteIdOf(created),
		};
		const carol = harness.connectClient(CAROL);

		const answer = await carol.enter(workspace, note, {
			cursor: 0,
			selection: { start: 0, end: 0 },
		});

		expect(answer).toEqual({
			type: "presence_refused",
			workspace,
			object: note,
			reason: "workspace_not_found",
		});
	});

	test("ends the presence of a member whose membership the instance admin revokes", async () => {
		const { harness, workspace } = await startTeam();
		const created = await harness.call({
			actor: ALICE,
			workspace,
			operation: "workbench/reference.createNote",
			input: { title: "Plan" },
		});
		const note = {
			plugin: REFERENCE_PLUGIN,
			type: "note",
			id: noteIdOf(created),
		};
		const alice = harness.connectClient(ALICE);
		const bob = harness.connectClient(BOB);
		await alice.enter(workspace, note, {
			cursor: 1,
			selection: { start: 1, end: 1 },
		});
		await bob.enter(workspace, note, {
			cursor: 2,
			selection: { start: 2, end: 2 },
		});
		await alice.next();

		await harness.call({
			actor: ADMIN,
			workspace,
			operation: "core.revokeMembership",
			input: { actor: BOB },
		});

		expect([await bob.next(), await alice.next()]).toEqual([
			{
				type: "presence_ended",
				workspace,
				object: note,
				reason: "access_revoked",
			},
			{
				type: "presence",
				workspace,
				object: note,
				present: [{ actor: ALICE, cursor: 1, selection: { start: 1, end: 1 } }],
			},
		]);
	});
});
