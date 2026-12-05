import { describe, expect, test } from "bun:test";
import {
	LIST_NOTES,
	NOTES_CHANNEL,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import type { ChannelListener, ShellWorkspace } from "@workbench/sdk/client";
import { type LiveNotes, watchNotes } from "./live-notes.ts";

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

	readonly workspace: ShellWorkspace = {
		id: WORKSPACE,
		call: (operation, input) => {
			const { promise, resolve, reject } = Promise.withResolvers<unknown>();
			// The view's handlers are attached to `promise` before the test
			// awaits it, so they have run once the awaited answer arrives.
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
