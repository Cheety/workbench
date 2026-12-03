import { describe, expect, test } from "bun:test";
import { shortcut } from "@workbench/sdk";
import { commandName } from "../command-name.ts";
import {
	type ClientPluginLoaders,
	InvalidClientPluginError,
	loadClientPlugins,
} from "./client-plugins.ts";

const Layout = () => null;

const OtherLayout = () => null;

const NotesView = () => null;

const ClockEntry = () => null;

const NotesEntry = () => null;

const MESSAGES = {
	en: { notes: "Notes" },
	de: { notes: "Notizen" },
};

function loaderOf(definition: unknown): () => Promise<unknown> {
	return () => Promise.resolve({ default: definition });
}

describe("loading the client parts of the active plugins", () => {
	test("lists the layouts of the active plugins in their order of activation and translates the titles of the views", async () => {
		const loaders: ClientPluginLoaders = {
			"acme/other-layout": loaderOf({
				messages: { en: {}, de: {} },
				layout: OtherLayout,
			}),
			"acme/layout": loaderOf({ messages: { en: {}, de: {} }, layout: Layout }),
			"acme/notes": loaderOf({
				messages: MESSAGES,
				views: [
					{
						id: "list",
						title: "notes",
						component: NotesView,
						regions: ["main", "sidebar"],
					},
				],
			}),
		};

		const plugins = await loadClientPlugins(
			loaders,
			["acme/notes", "acme/layout", "acme/other-layout"],
			"de",
		);

		expect(plugins).toEqual({
			layouts: [
				{ plugin: "acme/layout", component: Layout },
				{ plugin: "acme/other-layout", component: OtherLayout },
			],
			views: [
				{
					id: "acme/notes.list",
					title: "Notizen",
					component: NotesView,
					regions: ["main", "sidebar"],
				},
			],
			settingLabels: new Map(),
			commands: [],
			contributions: [],
		});
	});

	test("names the commands of a plugin after it, translates their titles and keeps their default shortcuts", async () => {
		const opened: string[] = [];
		const loaders: ClientPluginLoaders = {
			"acme/notes": loaderOf({
				messages: {
					en: { add: "Add a note", untitled: "Untitled", list: "Show notes" },
					de: {
						add: "Notiz anlegen",
						untitled: "Ohne Titel",
						list: "Notizen zeigen",
					},
				},
				commands: [
					{
						kind: "operation",
						id: "addNote",
						title: "add",
						shortcut: "Alt+Shift+N",
						operation: "createNote",
						input: (messages: Readonly<Record<string, string>>) => ({
							title: messages.untitled,
						}),
					},
					{
						kind: "client",
						id: "showList",
						title: "list",
						run: ({ openView }: { openView: (view: string) => void }) =>
							openView("list"),
					},
				],
			}),
		};

		const { commands } = await loadClientPlugins(loaders, ["acme/notes"], "de");
		const [addNote, showList] = commands;
		showList?.action.kind === "client" &&
			showList.action.run({ openView: (view) => opened.push(view) });

		expect(
			commands.map(({ id, title, defaultShortcut }) => ({
				id,
				title,
				defaultShortcut,
			})),
		).toEqual([
			{
				id: commandName("acme/notes.addNote"),
				title: "Notiz anlegen",
				defaultShortcut: shortcut("Alt+Shift+N"),
			},
			{
				id: commandName("acme/notes.showList"),
				title: "Notizen zeigen",
				defaultShortcut: null,
			},
		]);
		expect(
			addNote?.action.kind === "operation" && {
				operation: addNote.action.operation,
				input: addNote.action.input(),
			},
		).toEqual({
			operation: "acme/notes.createNote",
			input: { title: "Ohne Titel" },
		});
		expect(opened).toEqual(["acme/notes.list"]);
	});

	test.each([
		["a default shortcut typing would trigger", { shortcut: "N" }],
		["an id that is not camelCase", { id: "add-note" }],
		[
			"an operation that is not camelCase",
			{ operation: "acme/notes.createNote" },
		],
	])("refuses a client part with a command with %s", async (_case, flaw) => {
		const loaders: ClientPluginLoaders = {
			"acme/notes": loaderOf({
				messages: { en: { add: "Add" }, de: { add: "Anlegen" } },
				commands: [
					{
						kind: "operation",
						id: "addNote",
						title: "add",
						operation: "createNote",
						input: () => ({}),
						...flaw,
					},
				],
			}),
		};

		await expect(
			loadClientPlugins(loaders, ["acme/notes"], "en"),
		).rejects.toThrow(InvalidClientPluginError);
	});

	test("lists a region contribution of a plugin without a view under the name of the plugin", async () => {
		const loaders: ClientPluginLoaders = {
			"acme/clock": loaderOf({
				messages: { en: {}, de: {} },
				contributions: [
					{
						id: "time",
						region: "main",
						place: "toolbar",
						component: ClockEntry,
					},
				],
			}),
		};

		const plugins = await loadClientPlugins(loaders, ["acme/clock"], "en");

		expect(plugins.contributions).toEqual([
			{
				id: "acme/clock.time",
				region: "main",
				place: "toolbar",
				component: ClockEntry,
			},
		]);
	});

	test.each([
		["one order of activation", ["acme/clock", "acme/notes"]],
		["the other order of activation", ["acme/notes", "acme/clock"]],
	])(
		"orders the region contributions by their order, then by name, in %s",
		async (_case, active) => {
			const loaders: ClientPluginLoaders = {
				"acme/clock": loaderOf({
					messages: { en: {}, de: {} },
					contributions: [
						{
							id: "time",
							region: "main",
							place: "toolbar",
							component: ClockEntry,
						},
						{
							id: "alarm",
							region: "main",
							place: "toolbar",
							order: 10,
							component: ClockEntry,
						},
					],
				}),
				"acme/notes": loaderOf({
					messages: MESSAGES,
					contributions: [
						{
							id: "count",
							region: "main",
							place: "toolbar",
							component: NotesEntry,
						},
						{
							id: "search",
							region: "main",
							place: "toolbar",
							order: -5,
							component: NotesEntry,
						},
					],
				}),
			};

			const plugins = await loadClientPlugins(loaders, active, "en");

			expect(plugins.contributions.map(({ id }) => id)).toEqual([
				"acme/notes.search",
				"acme/clock.time",
				"acme/notes.count",
				"acme/clock.alarm",
			]);
		},
	);

	test("leaves out the region contributions of a plugin that is not active", async () => {
		const loaders: ClientPluginLoaders = {
			"acme/clock": loaderOf({
				messages: { en: {}, de: {} },
				contributions: [
					{
						id: "time",
						region: "main",
						place: "toolbar",
						component: ClockEntry,
					},
				],
			}),
			"acme/notes": loaderOf({ messages: MESSAGES }),
		};

		const plugins = await loadClientPlugins(loaders, ["acme/notes"], "en");

		expect(plugins.contributions).toEqual([]);
	});

	test.each([
		["an id that is not camelCase", { id: "current-time" }],
		["a region no layout has", { region: "basement" }],
		["a place a region does not have", { place: "sidebar" }],
		["an order that is no integer", { order: 1.5 }],
		["no component", { component: "clock" }],
	])(
		"refuses a client part with a region contribution with %s",
		async (_case, flaw) => {
			const loaders: ClientPluginLoaders = {
				"acme/clock": loaderOf({
					messages: { en: {}, de: {} },
					contributions: [
						{
							id: "time",
							region: "main",
							place: "toolbar",
							component: ClockEntry,
							...flaw,
						},
					],
				}),
			};

			await expect(
				loadClientPlugins(loaders, ["acme/clock"], "en"),
			).rejects.toThrow(InvalidClientPluginError);
		},
	);

	test("refuses a client part with two region contributions of the same id", async () => {
		const loaders: ClientPluginLoaders = {
			"acme/clock": loaderOf({
				messages: { en: {}, de: {} },
				contributions: [
					{
						id: "time",
						region: "main",
						place: "toolbar",
						component: ClockEntry,
					},
					{
						id: "time",
						region: "statusBar",
						place: "footer",
						component: ClockEntry,
					},
				],
			}),
		};

		await expect(
			loadClientPlugins(loaders, ["acme/clock"], "en"),
		).rejects.toThrow(InvalidClientPluginError);
	});

	test("translates the labels a plugin gives its settings and their choices", async () => {
		const loaders: ClientPluginLoaders = {
			"acme/notes": loaderOf({
				messages: {
					en: { order: "Order", newest: "Newest first" },
					de: { order: "Reihenfolge", newest: "Neueste zuerst" },
				},
				settings: [
					{
						key: "noteOrder",
						label: "order",
						choices: [{ value: "newestFirst", label: "newest" }],
					},
				],
			}),
		};

		const plugins = await loadClientPlugins(loaders, ["acme/notes"], "de");

		expect(plugins.settingLabels).toEqual(
			new Map([
				[
					"acme/notes.noteOrder",
					{
						label: "Reihenfolge",
						choices: [{ value: "newestFirst", label: "Neueste zuerst" }],
					},
				],
			]),
		);
	});

	test("loads nothing for an active plugin without a client part whose name every object has as a property", async () => {
		const plugins = await loadClientPlugins({}, ["constructor"], "en");

		expect(plugins).toEqual({
			layouts: [],
			views: [],
			settingLabels: new Map(),
			commands: [],
			contributions: [],
		});
	});

	test.each([
		["no messages", { views: [] }],
		["messages without German", { messages: { en: {} } }],
		["views that are no list", { messages: MESSAGES, views: "list" }],
		[
			"a view without a component",
			{ messages: MESSAGES, views: [{ id: "list", title: "notes" }] },
		],
		[
			"a view whose title is no key",
			{
				messages: MESSAGES,
				views: [{ id: "list", title: 1, component: NotesView }],
			},
		],
		[
			"a view without regions",
			{
				messages: MESSAGES,
				views: [{ id: "list", title: "notes", component: NotesView }],
			},
		],
		[
			"a view allowed in no region",
			{
				messages: MESSAGES,
				views: [
					{ id: "list", title: "notes", component: NotesView, regions: [] },
				],
			},
		],
		[
			"a view allowed in a region no layout has",
			{
				messages: MESSAGES,
				views: [
					{
						id: "list",
						title: "notes",
						component: NotesView,
						regions: ["main", "basement"],
					},
				],
			},
		],
		["a layout that is no component", { messages: MESSAGES, layout: "grid" }],
		[
			"a setting label without a key",
			{ messages: MESSAGES, settings: [{ label: "notes" }] },
		],
		[
			"a choice whose value is a list",
			{
				messages: MESSAGES,
				settings: [
					{ key: "noteOrder", choices: [{ value: [], label: "notes" }] },
				],
			},
		],
	])("rejects a client part with %s", async (_, definition) => {
		const loading = loadClientPlugins(
			{ "acme/notes": loaderOf(definition) },
			["acme/notes"],
			"en",
		);

		await expect(loading).rejects.toBeInstanceOf(InvalidClientPluginError);
	});
});
