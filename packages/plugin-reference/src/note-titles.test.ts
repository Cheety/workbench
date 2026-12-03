import { describe, expect, test } from "bun:test";
import { noteTitlesOfReference } from "./note-titles.ts";

describe("the NoteTitles service of the reference plugin", () => {
	test("cuts the title to the 200 characters a note accepts, without trailing space", () => {
		const text = `${"a".repeat(199)} ${"b".repeat(20)}`;

		const title = noteTitlesOfReference.titleFor(text);

		expect(title).toBe("a".repeat(199));
	});

	test("gives text of nothing but whitespace an empty title", () => {
		expect(noteTitlesOfReference.titleFor(" \t\n ")).toBe("");
	});
});
