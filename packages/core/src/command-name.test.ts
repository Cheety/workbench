import { describe, expect, test } from "bun:test";
import {
	commandName,
	InvalidCommandNameError,
	isCommandName,
} from "./command-name.ts";

describe("the name of a command", () => {
	test.each([
		"workbench/reference.createNote",
		"workbench/default-layout.resetLayout",
		"core.k",
	])(
		"is taken as the name of a plugin and an id in camelCase, joined by a dot: %p",
		(text) => {
			expect(isCommandName(text)).toBe(true);
		},
	);

	test.each([
		["no plugin", "createNote"],
		["a blank", "workbench/reference.create note"],
		["a plugin in uppercase", "Reference.createNote"],
		["an id that starts in uppercase", "workbench/reference.CreateNote"],
		["an id with a hyphen", "workbench/reference.create-note"],
		["two dots", "workbench/reference.notes.create"],
	])("is refused for %s", (_case, text) => {
		expect(isCommandName(text)).toBe(false);
	});

	test("cannot be made from a text that names no command", () => {
		expect(() => commandName("createNote")).toThrow(InvalidCommandNameError);
	});
});
