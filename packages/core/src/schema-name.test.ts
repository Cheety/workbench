import { describe, expect, test } from "bun:test";
import {
	InvalidSchemaNameError,
	pluginSchemaName,
	schemaName,
} from "./schema-name.ts";

describe("schema names", () => {
	test.each([
		["longer than Postgres keeps", `plugin_${"a".repeat(57)}`],
		["not a plain lowercase identifier", 'plugin_x"; DROP SCHEMA core; --'],
		["starting with a digit", "1plugin"],
	])("reject a name %s", (_, value) => {
		expect(() => schemaName(value)).toThrow(InvalidSchemaNameError);
	});

	test("accept a name of 63 characters", () => {
		const longest = `plugin_${"a".repeat(56)}`;

		expect(String(schemaName(longest))).toBe(longest);
	});
});

describe("the schema of a plugin", () => {
	test("is named after publisher and name, joined by two underscores, with underscores for hyphens", () => {
		expect(pluginSchemaName("acme/sticky-notes")).toBe(
			schemaName("plugin_acme__sticky_notes"),
		);
	});

	test.each([
		["a-b/c", "a/b-c"],
		["a/b-c", "a-b/c"],
	])("of %p differs from the schema of %p", (one, other) => {
		expect(pluginSchemaName(one)).not.toBe(pluginSchemaName(other));
	});
});
