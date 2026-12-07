import { describe, expect, test } from "bun:test";
import { servedDirectoryClaims, servedPathOf } from "./served-plugin-files.ts";

const PREFIX = "0123456789abcdef";

const notes = { digest: `${PREFIX}${"1".repeat(48)}`, servesFiles: true };

const board = { digest: `${PREFIX}${"2".repeat(48)}`, servesFiles: true };

const tasks = {
	digest: `fedcba9876543210${"3".repeat(48)}`,
	servesFiles: true,
};

describe("the served client files of an artifact", () => {
	test("lie below the first 16 hex digits of its digest", () => {
		expect(servedPathOf(notes.digest, "chunks/index-a1.js")).toBe(
			`/plugins/${PREFIX}/chunks/index-a1.js`,
		);
	});
});

describe("claiming the served directories of artifacts", () => {
	test("gives each artifact its own directory when their prefixes differ", () => {
		expect(servedDirectoryClaims([notes, tasks])).toEqual([
			{ kind: "claimed", artifact: notes },
			{ kind: "claimed", artifact: tasks },
		]);
	});

	test("refuses a later artifact whose digest shares the prefix of an earlier one", () => {
		expect(servedDirectoryClaims([notes, tasks, board])).toEqual([
			{ kind: "claimed", artifact: notes },
			{ kind: "claimed", artifact: tasks },
			{
				kind: "collides",
				artifact: board,
				holder: notes,
				directory: `/plugins/${PREFIX}/`,
			},
		]);
	});

	test("lets an artifact that serves no files share a prefix", () => {
		const serverOnly = { ...board, servesFiles: false };

		expect(servedDirectoryClaims([notes, serverOnly])).toEqual([
			{ kind: "claimed", artifact: notes },
			{ kind: "claimed", artifact: serverOnly },
		]);
	});

	test("lets the same artifact appear twice, because its files are the same", () => {
		expect(servedDirectoryClaims([notes, { ...notes }])).toEqual([
			{ kind: "claimed", artifact: notes },
			{ kind: "claimed", artifact: notes },
		]);
	});
});
