import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { type Keyset, pageOf, type RowsAfter } from "./keyset-pages.ts";

type Note = { readonly title: string; readonly rank: number };

const note = z.object({ title: z.string(), rank: z.number().int() });

const notes: Keyset<Note, number> = {
	list: "the notes",
	row: note,
	position: z.tuple([z.number().int()]).transform(([rank]) => rank),
	positionOf: (row) => row.rank,
	encode: (rank) => [rank],
};

const STORED: readonly Note[] = [
	{ title: "first", rank: 1 },
	{ title: "second", rank: 2 },
	{ title: "third", rank: 3 },
];

const storedNotesAfter: RowsAfter<number> = async (after, upTo) =>
	STORED.filter((stored) => after === null || stored.rank > after).slice(
		0,
		upTo,
	);

const notesByTitle: Keyset<Note, string> = {
	list: "the notes by title",
	row: note,
	position: z.tuple([z.string()]).transform(([title]) => title),
	positionOf: (row) => row.title,
	encode: (title) => [title],
};

const notesByTitleField: Keyset<Note, string> = {
	list: "the notes by title field",
	row: note,
	position: z.object({ title: z.string() }).transform(({ title }) => title),
	positionOf: (row) => row.title,
	encode: (title) => ({ title }),
};

class NoNextCursorError extends Error {
	constructor(list: string) {
		super(`the first page of ${list} has no next cursor`);
		this.name = "NoNextCursorError";
	}
}

async function cursorAfterTheFirstNote<Position>(
	keyset: Keyset<Note, Position>,
): Promise<string> {
	const page = await pageOf(
		keyset,
		{ limit: 1, cursor: null },
		async () => STORED,
	);
	if (page.nextCursor === null) throw new NoNextCursorError(keyset.list);
	return page.nextCursor;
}

describe("a page of a keyset", () => {
	test("continues after the last row of the page before when given its cursor", async () => {
		const first = await pageOf(
			notes,
			{ limit: 2, cursor: null },
			storedNotesAfter,
		);

		const second = await pageOf(
			notes,
			{ limit: 2, cursor: first.nextCursor },
			storedNotesAfter,
		);

		expect(first.rows.map((row) => row.title)).toEqual(["first", "second"]);
		expect(second).toEqual({
			rows: [{ title: "third", rank: 3 }],
			nextCursor: null,
		});
	});

	test.each([
		["that is no base64url JSON", async () => "not a cursor"],
		[
			"of a list that encodes something else than a position",
			() => cursorAfterTheFirstNote(notesByTitleField),
		],
		[
			"of a list whose position the keyset does not accept",
			() => cursorAfterTheFirstNote(notesByTitle),
		],
		[
			"that was cut short",
			async () => (await cursorAfterTheFirstNote(notes)).slice(0, -1),
		],
		[
			"that encodes its position differently than the keyset",
			async () => `${await cursorAfterTheFirstNote(notes)}=`,
		],
		[
			"that carries more than its position",
			async () => `${await cursorAfterTheFirstNote(notes)}~~`,
		],
	])("is refused for a cursor %s", async (_case, tampered) => {
		const cursor = await tampered();

		const paging = pageOf(notes, { limit: 2, cursor }, storedNotesAfter);

		expect(await paging.catch((error: unknown) => error)).toMatchObject({
			name: "OperationError",
			kind: "rejected",
			code: "invalid_cursor",
			message: "the cursor does not name a position in the notes",
		});
	});
});
