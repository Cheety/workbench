import { describe, expect, test } from "bun:test";
import { workspaceId } from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { LayoutBar, type LayoutBarProps, nameIn } from "./layout-bar.tsx";

const ACCOUNTS = {
	id: workspaceId("00000000-0000-4000-8000-00000000acc0"),
	name: "Accounts",
};

const TRAVEL = {
	id: workspaceId("00000000-0000-4000-8000-0000000074a1"),
	name: "Travel",
};

const REVIEW = {
	id: "00000000-0000-4000-8000-0000000e0001",
	name: "Review",
	layoutPlugin: "workbench/default-layout",
	publishedAt: "2026-11-26T08:00:00.000Z",
};

const DEFAULT_PROPS: LayoutBarProps = {
	workspaces: [ACCOUNTS, TRAVEL],
	workspace: TRAVEL.id,
	replacingPlugin: null,
	isSaveFailed: false,
	workspaceLayouts: [],
	opened: null,
	isWorkspaceLayoutMissing: false,
	publication: null,
	canPublish: true,
	onSwitchWorkspace: () => {},
	onReset: () => {},
	onAdopt: () => {},
	onPublish: () => {},
};

function markupOf(props: Partial<LayoutBarProps>): string {
	return renderToStaticMarkup(
		<LocaleProvider locale="de">
			<LayoutBar {...DEFAULT_PROPS} {...props} />
		</LocaleProvider>,
	);
}

function textOf(props: Partial<LayoutBarProps>): string {
	return markupOf(props)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ");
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

	test("links each workspace layout of the workspace to its address", () => {
		expect(markupOf({ workspaceLayouts: [REVIEW] })).toMatch(
			new RegExp(
				`<a href="\\?workspace=${TRAVEL.id}&amp;layout=${REVIEW.id}"[^>]*>Review</a>`,
			),
		);
	});

	test("names the opened workspace layout and offers to adopt it as a copy", () => {
		expect(textOf({ opened: REVIEW })).toContain(
			"Das Workspace-Layout „Review“ ist geöffnet. Deine Änderungen daran werden erst gespeichert, wenn du es übernimmst. Als Kopie übernehmen",
		);
	});

	test("offers no adoption while no workspace layout is open", () => {
		expect(textOf({})).not.toContain("Als Kopie übernehmen");
	});

	test("says when the workspace layout of the address cannot be opened", () => {
		expect(textOf({ isWorkspaceLayoutMissing: true })).toContain(
			"Das Workspace-Layout aus der Adresse gibt es nicht.",
		);
	});

	test("offers to publish the layout under a name", () => {
		expect(textOf({})).toContain(
			"Name des Workspace-Layouts Layout veröffentlichen",
		);
	});

	test.each([
		[
			{ kind: "published", workspaceLayout: REVIEW } as const,
			"Als Workspace-Layout „Review“ veröffentlicht.",
		],
		[
			{ kind: "forbidden" } as const,
			"Deine Rolle erlaubt dir nicht, in diesem Workspace Layouts zu veröffentlichen.",
		],
		[
			{ kind: "failed" } as const,
			"Das Layout konnte nicht veröffentlicht werden.",
		],
	])("says how publishing ended: %o", (publication, text) => {
		expect(textOf({ publication })).toContain(text);
	});

	test("disables publishing while it is not possible", () => {
		expect(markupOf({ canPublish: false })).toMatch(
			/<button type="submit"[^>]* disabled=""[^>]*>Layout veröffentlichen<\/button>/,
		);
	});

	test("says while a publication is in flight", () => {
		expect(textOf({ publication: { kind: "publishing" } })).toContain(
			"Das Layout wird veröffentlicht…",
		);
	});
});

describe("the name in the form to publish", () => {
	test("is the text the user entered", () => {
		const form = new FormData();
		form.set("name", "Review");

		expect(nameIn(form)).toBe("Review");
	});

	test("is empty when the field holds a file instead of text", () => {
		const form = new FormData();
		form.set("name", new File(["x"], "review.txt"));

		expect(nameIn(form)).toBe("");
	});
});
