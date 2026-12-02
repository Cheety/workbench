import { describe, expect, test } from "bun:test";
import {
	type JsonSchema,
	type SettingField,
	settingFieldOf,
	valueIn,
} from "./setting-field.ts";

describe("the field the settings render for a JSON schema", () => {
	test("offers the values of an enum as choices", () => {
		expect(
			settingFieldOf({
				type: "string",
				enum: ["newestFirst", "oldestFirst"],
			}),
		).toEqual({ kind: "choice", choices: ["newestFirst", "oldestFirst"] });
	});

	test("offers a switch for a boolean", () => {
		expect(settingFieldOf({ type: "boolean" })).toEqual({ kind: "switch" });
	});

	test.each<[JsonSchema, SettingField]>([
		[
			{ type: "integer", minimum: 8, maximum: 32 },
			{ kind: "number", isInteger: true, minimum: 8, maximum: 32 },
		],
		[
			{ type: "number" },
			{ kind: "number", isInteger: false, minimum: null, maximum: null },
		],
	])("offers a number field for %o", (schema, field) => {
		expect(settingFieldOf(schema)).toEqual(field);
	});

	test("offers a text field for a string, within its lengths", () => {
		expect(
			settingFieldOf({ type: "string", minLength: 1, maxLength: 80 }),
		).toEqual({ kind: "text", minLength: 1, maxLength: 80 });
	});

	test.each<JsonSchema>([
		{ type: "object", properties: {} },
		{ type: "array", items: { type: "string" } },
	])("offers a JSON field for the object or list %o", (schema) => {
		expect(settingFieldOf(schema)).toEqual({ kind: "json" });
	});

	test.each<JsonSchema>([
		{ anyOf: [{ type: "string" }, { type: "number" }] },
		{ type: ["string", "null"] },
		{ enum: [] },
		{ enum: [{ nested: true }] },
	])("offers no field for the unsupported shape %o", (schema) => {
		expect(settingFieldOf(schema)).toEqual({ kind: "unsupported" });
	});
});

function formWith(entries: Readonly<Record<string, string>>): FormData {
	const form = new FormData();
	for (const [name, value] of Object.entries(entries)) form.set(name, value);
	return form;
}

describe("the value a settings field holds", () => {
	test("is the choice at the chosen position", () => {
		expect(
			valueIn(
				{ kind: "choice", choices: ["newestFirst", "oldestFirst"] },
				formWith({ value: "1" }),
			),
		).toBe("oldestFirst");
	});

	test.each([
		[{ value: "on" }, true],
		[{}, false],
	])("is whether the switch is on: %o", (entries, value) => {
		expect(valueIn({ kind: "switch" }, formWith(entries))).toBe(value);
	});

	test("is the number entered", () => {
		expect(
			valueIn(
				{ kind: "number", isInteger: true, minimum: null, maximum: null },
				formWith({ value: "12" }),
			),
		).toBe(12);
	});

	test("is the text entered", () => {
		expect(
			valueIn(
				{ kind: "text", minLength: null, maxLength: null },
				formWith({ value: "Notes" }),
			),
		).toBe("Notes");
	});

	test("is no value when the field holds a file instead of text", () => {
		const form = new FormData();
		form.set("value", new File(["x"], "value.txt"));

		expect(
			valueIn({ kind: "text", minLength: null, maxLength: null }, form),
		).toBeUndefined();
	});

	test("is the JSON entered in the JSON field", () => {
		expect(
			valueIn({ kind: "json" }, formWith({ value: '{"columns": [1, 2]}' })),
		).toEqual({ columns: [1, 2] });
	});

	test.each(["{columns: 1}", "", "[1, 2"])(
		"is no value when the JSON field holds %p, which is no JSON",
		(entered) => {
			expect(
				valueIn({ kind: "json" }, formWith({ value: entered })),
			).toBeUndefined();
		},
	);

	test("is no value when the number field holds no number", () => {
		expect(
			valueIn(
				{ kind: "number", isInteger: false, minimum: null, maximum: null },
				formWith({ value: "twelve" }),
			),
		).toBeUndefined();
	});
});
