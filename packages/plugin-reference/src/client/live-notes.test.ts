import { describe, expect, test } from "bun:test";
import {
	LIST_NOTES,
	NOTES_CHANNEL,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import type {
	ChannelListener,
	ObjectPresence,
	ObjectRef,
	PresenceListener,
	PresenceState,
	ShellWorkspace,
} from "@workbench/sdk/client";
import {
	type LiveNotes,
	selectionStateOf,
	watchNotePresence,
	watchNotes,
} from "./live-notes.ts";

const WORKSPACE = "00000000-0000-4000-8000-00000000aaaa";

const NOTES = `${REFERENCE_PLUGIN}.${NOTES_CHANNEL}`;

type Call = {
	readonly operation: string;
	readonly input: unknown;
	readonly answer: (output: unknown) => Promise<void>;
	readonly fail: (error: Error) => Promise<void>;
};

class FakeWorkspace {
	readonly calls: Call[] = [];
	readonly listeners = new Map<string, ChannelListener>();
	readonly entered: {
		readonly object: ObjectRef;
		readonly states: PresenceState[];
		left: boolean;
		readonly emit: PresenceListener;
	}[] = [];

	readonly workspace: ShellWorkspace = {
		id: WORKSPACE,
		call: (operation, input) => {
			const { promise, resolve, reject } = Promise.withResolvers<unknown>();
			this.calls.push({
				operation,
				input,
				answer: async (output) => {
					resolve(output);
					await promise;
				},
				fail: async (error) => {
					reject(error);
					await promise.catch(() => undefined);
				},
			});
			return promise;
		},
		subscribe: (channel, listener) => {
			this.listeners.set(channel, listener);
			return () => this.listeners.delete(channel);
		},
		enter: (object, initial, onPresence) => {
			const record = {
				object,
				states: [initial],
				left: false,
				emit: onPresence,
			};
			this.entered.push(record);
			return {
				update: (state) => {
					record.states.push(state);
				},
				leave: () => {
					record.left = true;
				},
			};
		},
	};

	get notes(): ChannelListener {
		const listener = this.listeners.get(NOTES);
		if (listener === undefined) throw new Error("no view holds the channel");
		return listener;
	}

	call(index: number): Call {
		const call = this.calls[index];
		if (call === undefined) throw new Error(`no call ${index} was made`);
		return call;
	}
}

function noteList(...titles: string[]) {
	return {
		notes: titles.map((title, index) => ({
			id: `note-${index}`,
			title,
			createdAt: "2026-11-26T08:00:00.000Z",
		})),
	};
}

function watched(fake: FakeWorkspace) {
	const seen: LiveNotes[] = [];
	const stop = watchNotes(fake.workspace, (notes) => seen.push(notes));
	return { seen, stop };
}

describe("the notes the reference view shows", () => {
	test("are listed once the subscription to the notes channel holds", async () => {
		const fake = new FakeWorkspace();
		const { seen } = watched(fake);

		fake.notes.onSubscribed();
		await fake.call(0).answer(noteList("Plan"));

		expect([fake.calls[0]?.operation, fake.calls[0]?.input, seen]).toEqual([
			`${REFERENCE_PLUGIN}.${LIST_NOTES}`,
			{ limit: 20 },
			[
				{ kind: "loading" },
				{ kind: "listed", notes: [{ id: "note-0", title: "Plan" }] },
			],
		]);
	});

	test("are listed again on a message of the notes channel", async () => {
		const fake = new FakeWorkspace();
		const { seen } = watched(fake);
		fake.notes.onSubscribed();
		await fake.call(0).answer(noteList("Plan"));

		fake.notes.onMessage({ noteId: "note-1" });
		await fake.call(1).answer(noteList("Budget", "Plan"));

		expect(seen.at(-1)).toEqual({
			kind: "listed",
			notes: [
				{ id: "note-0", title: "Budget" },
				{ id: "note-1", title: "Plan" },
			],
		});
	});

	test("keep the latest listing when an older one answers after it", async () => {
		const fake = new FakeWorkspace();
		const { seen } = watched(fake);
		fake.notes.onSubscribed();
		fake.notes.onMessage({ noteId: "note-1" });

		await fake.call(1).answer(noteList("Budget", "Plan"));
		await fake.call(0).answer(noteList("Plan"));

		expect(seen.at(-1)).toEqual({
			kind: "listed",
			notes: [
				{ id: "note-0", title: "Budget" },
				{ id: "note-1", title: "Plan" },
			],
		});
	});

	test("show that they failed to load when the listing fails", async () => {
		const fake = new FakeWorkspace();
		const { seen } = watched(fake);
		fake.notes.onSubscribed();

		await fake.call(0).fail(new Error("listNotes answered with 500"));

		expect(seen.at(-1)).toEqual({ kind: "failed" });
	});

	test.each([
		["no list of notes", { notes: "Plan" }],
		["a note without a title", { notes: [{ id: "note-0" }] }],
	])(
		"show that they failed to load when the listing answers with %s",
		async (_case, output) => {
			const fake = new FakeWorkspace();
			const { seen } = watched(fake);
			fake.notes.onSubscribed();

			await fake.call(0).answer(output);

			expect(seen.at(-1)).toEqual({ kind: "failed" });
		},
	);

	test("leave the notes channel and ignore a pending listing once the view stops watching", async () => {
		const fake = new FakeWorkspace();
		const { seen, stop } = watched(fake);
		fake.notes.onSubscribed();

		stop();
		await fake.call(0).answer(noteList("Plan"));

		expect([fake.listeners.size, seen]).toEqual([0, [{ kind: "loading" }]]);
	});
});

describe("the presence in a note", () => {
	test.each([
		[null, null, { cursor: 0, selection: { start: 0, end: 0 } }],
		[4, 9, { cursor: 9, selection: { start: 4, end: 9 } }],
		[5, 5, { cursor: 5, selection: { start: 5, end: 5 } }],
	])(
		"turns selection (%p, %p) into a cursor and selection state",
		(start, end, expected) => {
			expect(selectionStateOf(start, end)).toEqual(expected);
		},
	);

	test("enters the note object, forwards present actors and updates, and leaves on cleanup", () => {
		const fake = new FakeWorkspace();
		const seen: (readonly ObjectPresence[])[] = [];
		const initial = selectionStateOf(0, 0);
		const session = watchNotePresence(fake.workspace, "note-1", initial, (p) =>
			seen.push(p),
		);
		const entry = fake.entered[0];
		if (entry === undefined) throw new Error("no note object was entered");

		const present: readonly ObjectPresence[] = [
			{
				actor: { kind: "user", id: "alice" },
				cursor: 3,
				selection: { start: 1, end: 3 },
			},
		];
		entry.emit(present);
		session.update(selectionStateOf(2, 5));
		session.leave();

		expect([entry.object, entry.states, entry.left, seen]).toEqual([
			{ plugin: REFERENCE_PLUGIN, type: "note", id: "note-1" },
			[initial, { cursor: 5, selection: { start: 2, end: 5 } }],
			true,
			[present],
		]);
	});
});
