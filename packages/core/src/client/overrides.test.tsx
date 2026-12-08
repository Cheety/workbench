import { describe, expect, test } from "bun:test";
import { shortcut } from "@workbench/sdk";
import {
	defineClientCatalog,
	defineClientPlugin,
	type ShellView,
} from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import { renderToReadableStream } from "react-dom/server";
import { commandName } from "../command-name.ts";
import { clientCatalogSchema } from "./client-catalog.ts";
import {
	type ClientPlugins,
	clientPluginsOf,
	type ShellCommand,
} from "./client-plugins.ts";
import { applyOverrides, type ListedOverride } from "./overrides.ts";
import { PluginChunks } from "./plugin-chunks.ts";

const NotesList = () => null;

const BoardCards = () => null;

const NOTES_LIST: ShellView = {
	id: "acme/notes.list",
	title: "Notes",
	component: NotesList,
	regions: ["main", "sidebar"],
};

const BOARD_CARDS: ShellView = {
	id: "acme/board.cards",
	title: "Cards",
	component: BoardCards,
	regions: ["sidebar"],
};

const createNote = async (): Promise<unknown> => ({ title: "Note" });

const createCard = async (): Promise<unknown> => ({ title: "Card" });

const CREATE_NOTE: ShellCommand = {
	id: commandName("acme/notes.createNote"),
	title: "Create note",
	defaultShortcut: shortcut("Alt+N"),
	action: {
		kind: "operation",
		operation: "acme/notes.createNote",
		input: createNote,
	},
};

const CREATE_CARD: ShellCommand = {
	id: commandName("acme/board.createCard"),
	title: "Create card",
	defaultShortcut: null,
	action: {
		kind: "operation",
		operation: "acme/board.createCard",
		input: createCard,
	},
};

const PLUGINS: ClientPlugins = {
	layouts: [],
	views: [NOTES_LIST, BOARD_CARDS],
	settingLabels: new Map(),
	commands: [CREATE_NOTE, CREATE_CARD],
	contributions: [],
};

const LIST_BY_CARDS: ListedOverride = {
	plugin: "acme/board",
	kind: "view",
	target: "acme/notes.list",
	replacement: "cards",
	isApproved: true,
};

const CREATE_NOTE_BY_CARD: ListedOverride = {
	plugin: "acme/board",
	kind: "command",
	target: "acme/notes.createNote",
	replacement: "createCard",
	isApproved: true,
};

describe("an override the instance admin approved", () => {
	test("shows the title and component of the replacing view under the name and in the regions of the replaced one", () => {
		const { views } = applyOverrides(PLUGINS, [LIST_BY_CARDS]);

		expect(views).toEqual([
			{
				id: "acme/notes.list",
				title: "Cards",
				component: BoardCards,
				regions: ["main", "sidebar"],
			},
			BOARD_CARDS,
		]);
	});

	test("gives the replaced command the title and action of the replacing one and keeps its name and default shortcut", () => {
		const { commands } = applyOverrides(PLUGINS, [CREATE_NOTE_BY_CARD]);

		expect(commands).toEqual([
			{
				id: commandName("acme/notes.createNote"),
				title: "Create card",
				defaultShortcut: shortcut("Alt+N"),
				action: CREATE_CARD.action,
			},
			CREATE_CARD,
		]);
	});

	test("leaves the replaced view as it is while the replacing plugin has no view of that id", () => {
		const { views } = applyOverrides(PLUGINS, [
			{ ...LIST_BY_CARDS, replacement: "lanes" },
		]);

		expect(views).toEqual(PLUGINS.views);
	});

	test("leaves the views alone for the override of a command of the same name", () => {
		const { views } = applyOverrides(PLUGINS, [
			{ ...LIST_BY_CARDS, kind: "command" },
		]);

		expect(views).toEqual(PLUGINS.views);
	});
});

describe("an override of a view whose code is not loaded yet", () => {
	test("loads the chunk of the replacing plugin, not that of the replaced one, once the view renders", async () => {
		const notesCatalog = defineClientCatalog({
			messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
			views: [{ id: "list", title: "notes", regions: ["main"] }],
		});
		const boardCatalog = defineClientCatalog({
			messages: { en: { cards: "Cards" }, de: { cards: "Karten" } },
			views: [{ id: "cards", title: "cards", regions: ["main"] }],
		});
		const served: Record<string, unknown> = {
			"/assets/board.js": defineClientPlugin(boardCatalog, {
				views: { cards: () => <p>The cards</p> },
			}),
		};
		const requested: string[] = [];
		const chunks = new PluginChunks(
			async (chunk) => {
				requested.push(chunk);
				return { default: served[chunk] };
			},
			async () => 200,
			() => {},
		);
		const plugins = clientPluginsOf(
			[
				{
					name: "acme/notes",
					client: {
						catalog: clientCatalogSchema.parse(notesCatalog),
						chunk: "/assets/notes.js",
						stylesheet: "/assets/notes.css",
					},
				},
				{
					name: "acme/board",
					client: {
						catalog: clientCatalogSchema.parse(boardCatalog),
						chunk: "/assets/board.js",
						stylesheet: "/assets/board.css",
					},
				},
			],
			chunks,
			"en",
		);
		const [List] = applyOverrides(plugins, [LIST_BY_CARDS]).views.map(
			({ component }) => component,
		);

		const stream = await renderToReadableStream(
			<LocaleProvider locale="en">
				{List === undefined ? null : <List />}
			</LocaleProvider>,
		);
		await stream.allReady;
		const markup = await new Response(stream).text();

		expect({ markup, requested }).toEqual({
			markup: expect.stringContaining("The cards"),
			requested: ["/assets/board.js"],
		});
	});
});

describe("an override the instance admin has not approved", () => {
	test("leaves the views and commands of every plugin as they are", () => {
		const shown = applyOverrides(PLUGINS, [
			{ ...LIST_BY_CARDS, isApproved: false },
			{ ...CREATE_NOTE_BY_CARD, isApproved: false },
		]);

		expect(shown).toEqual(PLUGINS);
	});
});
