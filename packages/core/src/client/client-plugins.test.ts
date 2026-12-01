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
	test("takes the layout of the first active plugin that has one and translates the titles of the views", async () => {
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
			layout: Layout,
			views: [
				{
					id: "notes.list",
					title: "Notizen",
					component: NotesView,
					regions: ["main", "sidebar"],
				},
			],
		});
	});

	test("loads nothing for an active plugin without a client part whose name every object has as a property", async () => {
		const plugins = await loadClientPlugins({}, ["constructor"], "en");

		expect(plugins).toEqual({ layout: null, views: [] });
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
	])("rejects a client part with %s", async (_, definition) => {
		const loading = loadClientPlugins(
			{ notes: loaderOf(definition) },
			["notes"],
			"en",
		);

		await expect(loading).rejects.toBeInstanceOf(InvalidClientPluginError);
	});
});
