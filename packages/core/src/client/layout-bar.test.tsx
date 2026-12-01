import { describe, expect, test } from "bun:test";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { LayoutBar, type LayoutBarProps } from "./layout-bar.tsx";

const ACCOUNTS = {
	id: "00000000-0000-4000-8000-00000000acc0",
	name: "Accounts",
};

const TRAVEL = { id: "00000000-0000-4000-8000-0000000074a1", name: "Travel" };

const DEFAULT_PROPS: LayoutBarProps = {
	workspaces: [ACCOUNTS, TRAVEL],
	workspace: TRAVEL.id,
	replacingPlugin: null,
	isSaveFailed: false,
	onSwitchWorkspace: () => {},
	onReset: () => {},
};

function textOf(props: Partial<LayoutBarProps>): string {
	const markup = renderToStaticMarkup(
		<LocaleProvider locale="de">
			<LayoutBar {...DEFAULT_PROPS} {...props} />
		</LocaleProvider>,
	);
	return markup.replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");
}

describe("the bar of the shell below the layout", () => {
	test("names the plugin whose layout replaces the default layout", () => {
		expect(textOf({ replacingPlugin: "board-layout" })).toContain(
			"Das Layout des Plugins „board-layout“ ersetzt das Default-Layout.",
		);
	});

	test("names no plugin while the default layout shows", () => {
		expect(textOf({ replacingPlugin: null })).not.toContain("ersetzt");
	});

	test("offers the command to reset the layout", () => {
		expect(textOf({})).toContain("Layout zurücksetzen");
	});

	test("offers each workspace of the user to switch to", () => {
		expect(textOf({})).toContain("Workspace Accounts Travel");
	});

	test("says that the layout is not saved without a workspace", () => {
		expect(textOf({ workspaces: [], workspace: null })).toContain(
			"Du bist in keinem Workspace Mitglied, deshalb wird dein Layout nicht gespeichert.",
		);
	});

	test("says when the layout could not be saved", () => {
		expect(textOf({ isSaveFailed: true })).toContain(
			"Das Layout konnte nicht gespeichert werden.",
		);
	});
});
