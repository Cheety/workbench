import { describe, expect, test } from "bun:test";
import {
	type ClientCommandCode,
	type CommandContext,
	defineClientCatalog,
	defineClientPlugin,
	shortcut,
} from "./index.ts";

const MESSAGES = {
	en: { notes: "Notes", createNote: "Create a note", untitled: "Untitled" },
	de: { notes: "Notizen", createNote: "Notiz anlegen", untitled: "Ohne Titel" },
};

const CATALOG = defineClientCatalog({
	messages: MESSAGES,
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
	commands: [
		{
			kind: "operation",
			id: "createNote",
			title: "createNote",
			shortcut: shortcut("Alt+N"),
			operation: "createNote",
		},
		{ kind: "client", id: "showNotes", title: "notes" },
	],
	contributions: [{ id: "badge", region: "main", place: "toolbar" }],
});

const Notes = () => null;

describe("defineClientPlugin", () => {
	test("pairs the texts of the catalog with the code by ID", () => {
		const input = (messages: typeof MESSAGES.en) => ({
			title: messages.untitled,
		});
		const run = () => {};

		const plugin = defineClientPlugin(CATALOG, {
			views: { notes: Notes },
			commands: { createNote: { input }, showNotes: { run } },
			contributions: { badge: Notes },
		});

		expect(plugin).toEqual({
			messages: MESSAGES,
			views: { notes: Notes },
			commands: { createNote: { input }, showNotes: { run } },
			contributions: { badge: Notes },
			layout: null,
		});
	});

	test("demands the code of every ID the catalog declares", () => {
		defineClientPlugin(CATALOG, {
			// @ts-expect-error the component of the view "notes" is missing
			views: {},
			commands: {
				createNote: { input: () => null },
				showNotes: { run: () => {} },
			},
			contributions: { badge: Notes },
		});
		defineClientPlugin(CATALOG, {
			views: { notes: Notes },
			commands: {
				// @ts-expect-error an operation command needs `input`, not `run`
				createNote: { run: () => {} },
				showNotes: { run: () => {} },
			},
			contributions: { badge: Notes },
		});
	});

	test("demands each kind of code the catalog declares IDs for", () => {
		// @ts-expect-error the code of the views is missing
		defineClientPlugin(CATALOG, {
			commands: {
				createNote: { input: () => null },
				showNotes: { run: () => {} },
			},
			contributions: { badge: Notes },
		});
		// @ts-expect-error the code of the commands is missing
		defineClientPlugin(CATALOG, {
			views: { notes: Notes },
			contributions: { badge: Notes },
		});
		// @ts-expect-error the code of the contributions is missing
		defineClientPlugin(CATALOG, {
			views: { notes: Notes },
			commands: {
				createNote: { input: () => null },
				showNotes: { run: () => {} },
			},
		});
		const viewCatalog = defineClientCatalog({
			messages: MESSAGES,
			views: [{ id: "notes", title: "notes", regions: ["main"] }],
		});
		// @ts-expect-error the code of the view "notes" is missing
		defineClientPlugin(viewCatalog, {});

		const plugin = defineClientPlugin(viewCatalog, { views: { notes: Notes } });

		expect(plugin.commands).toEqual({});
	});

	test("demands a layout exactly when the catalog declares one", () => {
		const layoutCatalog = defineClientCatalog({
			messages: MESSAGES,
			layout: true,
		});

		const plugin = defineClientPlugin(layoutCatalog, { layout: Notes });
		// @ts-expect-error the catalog declares a layout
		defineClientPlugin(layoutCatalog, {});
		// @ts-expect-error the catalog declares no layout
		defineClientPlugin(CATALOG, { layout: Notes });

		expect(plugin.layout).toBe(Notes);
	});

	test("lets a client command run synchronously or asynchronously", () => {
		const context: CommandContext = { openView: () => {} };
		const showNotesNow = (_context: CommandContext) => {};
		const showNotesLater = async (_context: CommandContext) => {};

		[showNotesNow(context), showNotesLater(context)] satisfies ReturnType<
			ClientCommandCode["run"]
		>[];
		defineClientPlugin(CATALOG, {
			views: { notes: Notes },
			commands: {
				createNote: { input: () => null },
				showNotes: { run: showNotesLater },
			},
			contributions: { badge: Notes },
		});
	});

	test("rejects a title that is not a key of the texts", () => {
		defineClientCatalog({
			messages: MESSAGES,
			// @ts-expect-error "missing" is no key of the texts
			views: [{ id: "notes", title: "missing", regions: ["main"] }],
		});
	});
});
