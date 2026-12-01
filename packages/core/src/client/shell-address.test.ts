import { describe, expect, test } from "bun:test";
import {
	addressShowing,
	readAddress,
	workspaceLayoutAddress,
} from "./shell-address.ts";

const WORKSPACE = "00000000-0000-4000-8000-00000000acc0";

const WORKSPACE_LAYOUT = "00000000-0000-4000-8000-0000000e0001";

describe("the address of the shell", () => {
	test("names the workspace and the workspace layout of a workspace layout", () => {
		expect(
			readAddress(
				workspaceLayoutAddress({
					workspace: WORKSPACE,
					workspaceLayout: WORKSPACE_LAYOUT,
				}),
			),
		).toEqual({ workspace: WORKSPACE, workspaceLayout: WORKSPACE_LAYOUT });
	});

	test("names neither without parameters", () => {
		expect(readAddress("")).toEqual({
			workspace: null,
			workspaceLayout: null,
		});
	});

	test("keeps the workspace layout while it is open", () => {
		const shown = addressShowing(
			new URL("https://workbench.example/?other=1"),
			{ workspace: WORKSPACE, workspaceLayout: WORKSPACE_LAYOUT },
		);

		expect([
			shown.searchParams.get("other"),
			readAddress(shown.search),
		]).toEqual([
			"1",
			{ workspace: WORKSPACE, workspaceLayout: WORKSPACE_LAYOUT },
		]);
	});

	test("drops the workspace layout once none is open", () => {
		const shown = addressShowing(
			new URL(
				`https://workbench.example/${workspaceLayoutAddress({ workspace: WORKSPACE, workspaceLayout: WORKSPACE_LAYOUT })}`,
			),
			{ workspace: WORKSPACE, workspaceLayout: null },
		);

		expect(readAddress(shown.search)).toEqual({
			workspace: WORKSPACE,
			workspaceLayout: null,
		});
	});
});
