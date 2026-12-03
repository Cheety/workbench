import { describe, expect, test } from "bun:test";
import type { ListedSetting } from "./settings-api.ts";
import { themeOf } from "./theme.ts";

const DEFAULT_THEME_SETTING: ListedSetting = {
	setting: "core.theme",
	schema: { type: "string", enum: ["light", "dark"] },
	levels: ["instance", "user"],
	default: "light",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "light" },
};

const NOTE_ORDER: ListedSetting = {
	setting: "workbench/reference.noteOrder",
	schema: { type: "string", enum: ["newestFirst", "oldestFirst"] },
	levels: ["instance", "workspace", "user"],
	default: "newestFirst",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "newestFirst" },
};

describe("the theme of the shell", () => {
	test("is the effective value of the theme setting", () => {
		const settings = [
			{
				...DEFAULT_THEME_SETTING,
				values: [{ level: "user" as const, value: "dark" }],
				effective: { level: "user" as const, value: "dark" },
			},
			NOTE_ORDER,
		];

		expect(themeOf(settings)).toBe("dark");
	});

	test.each([
		["no theme setting is listed", [NOTE_ORDER]],
		[
			"the effective value names no shipped theme",
			[
				{
					...DEFAULT_THEME_SETTING,
					effective: { level: "instance" as const, value: "purple" },
				},
			],
		],
	])("is light when %s", (_case, settings) => {
		expect(themeOf(settings)).toBe("light");
	});
});
