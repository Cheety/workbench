import { describe, expect, test } from "bun:test";
import { isPluginId, pluginIdProblem } from "./plugin-id.ts";
import { pluginSchemaName } from "./schema-name.ts";

describe("the ID of a plugin", () => {
	test.each([
		"workbench/reference",
		"acme/sticky-notes",
		"4tune/2do",
		"a-b-c/x-y-z",
	])("is a publisher and a name, joined by a slash: %p", (id) => {
		expect(isPluginId(id)).toBe(true);
	});

	test.each([
		["no publisher", "reference"],
		["an empty publisher", "/reference"],
		["an empty name", "workbench/"],
		["a third part", "workbench/reference/notes"],
		["an uppercase letter", "Workbench/reference"],
		["an underscore", "workbench/sticky_notes"],
		["a dot", "workbench/sticky.notes"],
		["a blank", "workbench/sticky notes"],
		["a leading hyphen", "workbench/-notes"],
		["a trailing hyphen", "workbench-/notes"],
		["two hyphens in a row", "work--bench/notes"],
	])("is refused for %s", (_case, id) => {
		expect(isPluginId(id)).toBe(false);
	});

	test("is refused once its schema name would exceed the 63 bytes Postgres keeps", () => {
		const tooLong = `${"p".repeat(27)}/${"n".repeat(28)}`;

		expect(pluginIdProblem(tooLong)).toBe(
			"must be short enough for its schema name to have at most 63 bytes, at most 54 letters, digits and hyphens in publisher and name together",
		);
	});

	test("is accepted with a schema name of exactly 63 bytes", () => {
		const longest = `${"p".repeat(27)}/${"n".repeat(27)}`;

		expect(pluginIdProblem(longest)).toBeUndefined();
		expect(String(pluginSchemaName(longest))).toHaveLength(63);
	});

	test("explains the format when it lacks a publisher", () => {
		expect(pluginIdProblem("reference")).toBe(
			'must be a publisher and a name joined by a slash, such as "workbench/reference", each of lowercase letters and digits, single hyphens between them',
		);
	});
});
