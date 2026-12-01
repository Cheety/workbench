import { describe, expect, test } from "bun:test";
import { everyPageOf, type ListedSetting } from "./settings-api.ts";

function settingNamed(setting: string): ListedSetting {
	return {
		setting,
		schema: { type: "boolean" },
		levels: ["user"],
		default: true,
		values: [],
		isLocked: false,
		effective: { level: "default", value: true },
	};
}

describe("the settings listed over the pages of the instance", () => {
	test("are those of every page, asking for each page after the cursor of the one before", async () => {
		const pages = new Map([
			[null, { settings: [settingNamed("a.first")], nextCursor: "c1" }],
			["c1", { settings: [settingNamed("a.second")], nextCursor: "c2" }],
			["c2", { settings: [settingNamed("a.third")], nextCursor: null }],
		]);
		const asked: (string | null)[] = [];

		const settings = await everyPageOf(async (cursor) => {
			asked.push(cursor);
			const page = pages.get(cursor);
			if (page === undefined) throw new Error(`no page after ${cursor}`);
			return page;
		});

		expect({ asked, settings: settings.map(({ setting }) => setting) }).toEqual(
			{
				asked: [null, "c1", "c2"],
				settings: ["a.first", "a.second", "a.third"],
			},
		);
	});
});
