import { describe, expect, test } from "bun:test";
import {
	LIST_NOTES,
	NOTE_BODY_TEXT,
	NOTE_OBJECT_TYPE,
	NOTES_CHANNEL,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import {
	actorId,
	type ChannelSubscriber,
	type DocumentStatus,
	type ObjectPresence,
	type ObjectRef,
	type PresenceObserver,
	type PresenceState,
	type ShellWorkspace,
	workspaceId,
} from "@workbench/sdk/client";
import * as Y from "yjs";
import {
	editNoteBody,
	type LiveNotes,
	type NoteBody,
	selectionStateOf,
	watchNotePresence,
	watchNotes,
} from "./live-notes.ts";

const WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000aaaa");

const NOTES = `${REFERENCE_PLUGIN}.${NOTES_CHANNEL}`;

type PresenceFrame =
	| ({ readonly type: "enter"; readonly object: ObjectRef } & PresenceState)
	| { readonly type: "leave"; readonly object: ObjectRef };

type HeldObject = {
	state: PresenceState | null;
	present: readonly ObjectPresence[] | null;
	readonly views: Set<PresenceObserver>;
};

function keyOf({ plugin, type, id }: ObjectRef): string {
	return `${plugin}/${type}/${id}`;
}

type Call = {
	readonly operation: string;
	readonly input: unknown;
	readonly answer: (output: unknown) => Promise<void>;
	readonly fail: (error: Error) => Promise<void>;
};

type OpenedDocument = {
	readonly object: ObjectRef;
	doc: Y.Doc;
	readonly onStatus: (status: DocumentStatus) => void;
	isClosed: boolean;
};

class FakeWorkspace {
	readonly calls: Call[] = [];
	readonly documents: OpenedDocument[] = [];
	heldOpenWith: string | null = null;
	readonly listeners = new Map<string, ChannelSubscriber>();
	readonly sent: PresenceFrame[] = [];
	readonly held = new Map<string, HeldObject>();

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
			const key = keyOf(object);
			const held = this.held.get(key) ?? {
				state: null,
				present: null,
				views: new Set<PresenceObserver>(),
			};
			this.held.set(key, held);
			held.views.add(onPresence);
			if (!Bun.deepEquals(held.state, initial)) {
				held.state = initial;
				this.sent.push({ type: "enter", object, ...initial });
			}
			if (held.present !== null) onPresence(held.present);
			return {
				update: (state) => {
					if (!held.views.has(onPresence)) return;
					held.state = state;
					this.sent.push({ type: "enter", object, ...state });
				},
				leave: () => {
					if (!held.views.delete(onPresence) || held.views.size > 0) return;
					this.held.delete(key);
					this.sent.push({ type: "leave", object });
				},
			};
		},
		openDocument: (object, onStatus) => {
			const opened: OpenedDocument = {
				object,
				doc: new Y.Doc(),
				onStatus,
				isClosed: false,
			};
			this.documents.push(opened);
			if (this.heldOpenWith !== null) {
				opened.doc.getText(NOTE_BODY_TEXT).insert(0, this.heldOpenWith);
				onStatus("opened");
			}
			return {
				get doc() {
					return opened.doc;
				},
				close: () => {
					opened.isClosed = true;
				},
			};
		},
	};

	replaceDoc(text: string): Y.Text {
		const replaced = new Y.Doc();
		const body = replaced.getText(NOTE_BODY_TEXT);
		body.insert(0, text);
		this.document.doc = replaced;
		this.document.onStatus("opened");
		return body;
	}

	get document(): OpenedDocument {
		const opened = this.documents.at(-1);
		if (opened === undefined) throw new Error("no view opened a document");
		return opened;
	}

	showPresent(object: ObjectRef, present: readonly ObjectPresence[]): void {
		const held = this.held.get(keyOf(object));
		if (held === undefined) throw new Error("no view holds the object");
		held.present = present;
		for (const view of held.views) view(present);
	}

	get notes(): ChannelSubscriber {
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

	const NOTE: ObjectRef = {
		plugin: REFERENCE_PLUGIN,
		type: "note",
		id: "note-1",
	};

	const ALICE_PRESENT: readonly ObjectPresence[] = [
		{
			actor: {
				kind: "user",
				id: actorId("00000000-0000-4000-9000-00000000a11c"),
			},
			cursor: 3,
			selection: { start: 1, end: 3 },
		},
	];

	function watchedPresence(fake: FakeWorkspace) {
		const seen: (readonly ObjectPresence[])[] = [];
		const session = watchNotePresence(
			fake.workspace,
			NOTE.id,
			selectionStateOf(0, 0),
			(present) => seen.push(present),
		);
		return { seen, session };
	}

	test("enters the note as a note object of the reference plugin with the initial selection", () => {
		const fake = new FakeWorkspace();

		watchedPresence(fake);

		expect(fake.sent).toEqual([
			{
				type: "enter",
				object: NOTE,
				cursor: 0,
				selection: { start: 0, end: 0 },
			},
		]);
	});

	test("shows the actors present in the note", () => {
		const fake = new FakeWorkspace();
		const { seen } = watchedPresence(fake);

		fake.showPresent(NOTE, ALICE_PRESENT);

		expect(seen).toEqual([ALICE_PRESENT]);
	});

	test("shows the actors present at once when another view already holds the note", () => {
		const fake = new FakeWorkspace();
		watchedPresence(fake);
		fake.showPresent(NOTE, ALICE_PRESENT);

		const { seen } = watchedPresence(fake);

		expect(seen).toEqual([ALICE_PRESENT]);
	});

	test("reports a changed selection in the note", () => {
		const fake = new FakeWorkspace();
		const { session } = watchedPresence(fake);

		session.update(selectionStateOf(2, 5));

		expect(fake.sent.at(-1)).toEqual({
			type: "enter",
			object: NOTE,
			cursor: 5,
			selection: { start: 2, end: 5 },
		});
	});

	test("leaves the note once the view stops watching", () => {
		const fake = new FakeWorkspace();
		const { session } = watchedPresence(fake);

		session.leave();

		expect(fake.sent.at(-1)).toEqual({ type: "leave", object: NOTE });
	});
});

function editedBody(fake: FakeWorkspace) {
	const seen: NoteBody[] = [];
	const editor = editNoteBody(fake.workspace, "note-1", (body) =>
		seen.push(body),
	);
	return { seen, editor };
}

function openedWith(fake: FakeWorkspace, text: string): Y.Text {
	const body = fake.document.doc.getText(NOTE_BODY_TEXT);
	body.insert(0, text);
	fake.document.onStatus("opened");
	return body;
}

describe("the body of a note in the reference view", () => {
	test("opens the collab document of the note and shows its body once it is opened", () => {
		const fake = new FakeWorkspace();

		const { seen } = editedBody(fake);
		openedWith(fake, "Hello");

		expect(fake.document.object).toEqual({
			plugin: REFERENCE_PLUGIN,
			type: NOTE_OBJECT_TYPE,
			id: "note-1",
		});
		expect(seen).toEqual([
			{ kind: "opening" },
			{ kind: "editable", text: "Hello" },
		]);
	});

	test("shows the body at once when another view already holds the document open", () => {
		const fake = new FakeWorkspace();
		fake.heldOpenWith = "Held";

		const { seen } = editedBody(fake);

		expect(seen).toEqual([
			{ kind: "opening" },
			{ kind: "editable", text: "Held" },
		]);
	});

	test("shows the body read-only when the shell opened the document without the edit right", () => {
		const fake = new FakeWorkspace();
		const { seen } = editedBody(fake);
		fake.document.doc.getText(NOTE_BODY_TEXT).insert(0, "Hello");

		fake.document.onStatus("read_only");

		expect(seen.at(-1)).toEqual({ kind: "readable", text: "Hello" });
	});

	test("shows the body another member changes", () => {
		const fake = new FakeWorkspace();
		const { seen } = editedBody(fake);
		const body = openedWith(fake, "Hello");

		body.insert(5, " world");

		expect(seen.at(-1)).toEqual({ kind: "editable", text: "Hello world" });
	});

	test("changes only the edited part of the body, so that a change of another member in the rest stays", () => {
		const fake = new FakeWorkspace();
		const { editor } = editedBody(fake);
		openedWith(fake, "Hello");
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(fake.document.doc));
		other.getText(NOTE_BODY_TEXT).insert(2, "X");

		editor.change("Hello", "Hello!");
		Y.applyUpdate(fake.document.doc, Y.encodeStateAsUpdate(other));

		expect(fake.document.doc.getText(NOTE_BODY_TEXT).toString()).toBe(
			"HeXllo!",
		);
	});

	test.each([
		{
			case: "typed after it",
			shown: "Hel",
			index: 3,
			inserted: "lo",
			edited: "Hel w",
			expected: "Hello w",
		},
		{
			case: "deleted before it",
			shown: "abc",
			index: 3,
			inserted: "X",
			edited: "ab",
			expected: "abX",
		},
		{
			case: "typed before it",
			shown: "abc",
			index: 0,
			inserted: "X",
			edited: "abcd",
			expected: "Xabcd",
		},
	])(
		"keeps a change of another member that arrived after the view showed the body it was edited from ($case)",
		({ shown, index, inserted, edited, expected }) => {
			const fake = new FakeWorkspace();
			const { editor } = editedBody(fake);
			const body = openedWith(fake, shown);
			body.insert(index, inserted);

			editor.change(shown, edited);

			expect(body.toString()).toBe(expected);
		},
	);

	test.each([
		["refused", "refused"],
		["ended", "ended"],
	] as const)(
		"shows the body as unavailable once the shell reports the document %s",
		(_case, status) => {
			const fake = new FakeWorkspace();
			const { seen } = editedBody(fake);
			openedWith(fake, "Hello");

			fake.document.onStatus(status);

			expect(seen.at(-1)).toEqual({ kind: "unavailable" });
		},
	);

	test("shows that the body is full once the shell reports the latest change was refused as too large", () => {
		const fake = new FakeWorkspace();
		const { seen } = editedBody(fake);
		openedWith(fake, "Hello");

		fake.document.onStatus("full");

		expect(seen.at(-1)).toEqual({ kind: "full" });
	});

	test("closes the document and shows nothing more once the view stops editing", () => {
		const fake = new FakeWorkspace();
		const { seen, editor } = editedBody(fake);
		const body = openedWith(fake, "Hello");

		editor.close();
		body.insert(0, "Late ");

		expect(fake.document.isClosed).toBe(true);
		expect(seen.at(-1)).toEqual({ kind: "editable", text: "Hello" });
	});

	test("shows and edits the body of the doc the shell replaced the old one with", () => {
		const fake = new FakeWorkspace();
		const { seen, editor } = editedBody(fake);
		const old = openedWith(fake, "Snapshot edited");
		const body = fake.replaceDoc("Snapshot");

		editor.change("Snapshot", "Snapshot!");
		body.insert(0, ">");
		old.insert(0, "Late ");

		expect(seen.slice(2)).toEqual([
			{ kind: "editable", text: "Snapshot" },
			{ kind: "editable", text: "Snapshot!" },
			{ kind: "editable", text: ">Snapshot!" },
		]);
	});
});
