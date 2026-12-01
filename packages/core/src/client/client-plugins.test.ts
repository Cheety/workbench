import { describe, expect, test } from "bun:test";
import {
	type ClientPluginLoaders,
	InvalidClientPluginError,
	loadClientPlugins,
} from "./client-plugins.ts";

const Layout = () => null;

const OtherLayout = () => null;

const NotesView = () => null;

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
			"other-layout": loaderOf({
				messages: { en: {}, de: {} },
				layout: OtherLayout,
			}),
			layout: loaderOf({ messages: { en: {}, de: {} }, layout: Layout }),
			notes: loaderOf({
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
			["notes", "layout", "other-layout"],
			"de",
		);

		expect(plugins).toEqual({
			layouts: [
				{ plugin: "layout", component: Layout },
				{ plugin: "other-layout", component: OtherLayout },
			],
			views: [
				{
					id: "notes.list",
					title: "Notizen",
					component: NotesView,
					regions: ["main", "sidebar"],
				},
			],
			settingLabels: new Map(),
		});
	});

	test("translates the labels a plugin gives its settings and their choices", async () => {
		const loaders: ClientPluginLoaders = {
			notes: loaderOf({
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

		const plugins = await loadClientPlugins(loaders, ["notes"], "de");

		expect(plugins.settingLabels).toEqual(
			new Map([
				[
					"notes.noteOrder",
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
			{ notes: loaderOf(definition) },
			["notes"],
			"en",
		);

		await expect(loading).rejects.toBeInstanceOf(InvalidClientPluginError);
	});
});
