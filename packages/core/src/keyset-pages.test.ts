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

function encoded(content: unknown): string {
	return Buffer.from(JSON.stringify(content)).toString("base64url");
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
		["that is no base64url JSON", "not a cursor"],
		["that encodes something else than a position", encoded({ page: 2 })],
		["whose position the keyset does not accept", encoded(["second"])],
		[
			"that encodes its position differently than the keyset",
			Buffer.from(" [2]").toString("base64url"),
		],
		["that carries more than its position", `${encoded([2])}~~`],
	])("is refused for a cursor %s", async (_case, cursor) => {
		const paging = pageOf(notes, { limit: 2, cursor }, storedNotesAfter);

		expect(await paging.catch((error: unknown) => error)).toMatchObject({
			name: "OperationError",
			kind: "rejected",
			code: "invalid_cursor",
			message: "the cursor does not name a position in the notes",
		});
	});

	test("accepts the cursor it encoded for a position", async () => {
		const page = await pageOf(
			notes,
			{ limit: 2, cursor: encoded([1]) },
			storedNotesAfter,
		);

		expect(page.rows.map((row) => row.title)).toEqual(["second", "third"]);
	});
});
