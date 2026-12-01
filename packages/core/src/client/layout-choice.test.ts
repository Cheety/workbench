import { describe, expect, test } from "bun:test";
import { chooseLayout } from "./layout-choice.ts";

const DefaultLayout = () => null;

const BoardLayout = () => null;

const DEFAULT = { plugin: "default-layout", component: DefaultLayout };

const BOARD = { plugin: "board-layout", component: BoardLayout };

describe("choosing the layout the shell shows", () => {
	test("shows the default layout when no other plugin replaces it", () => {
		expect(chooseLayout([DEFAULT], null)).toEqual({
			layout: DEFAULT,
			replacesDefault: false,
		});
	});

	test("shows the layout of the first active plugin and says that it replaces the default layout", () => {
		expect(chooseLayout([BOARD, DEFAULT], null)).toEqual({
			layout: BOARD,
			replacesDefault: true,
		});
	});

	test("shows the layout the saved layout names while its plugin is active", () => {
		expect(chooseLayout([BOARD, DEFAULT], "default-layout")).toEqual({
			layout: DEFAULT,
			replacesDefault: false,
		});
	});

	test("shows the layout of the first active plugin when the plugin the saved layout names is not active", () => {
		expect(chooseLayout([BOARD], "default-layout")).toEqual({
			layout: BOARD,
			replacesDefault: true,
		});
	});

	test("shows no layout when no active plugin has one", () => {
		expect(chooseLayout([], "default-layout")).toBeNull();
	});
});
