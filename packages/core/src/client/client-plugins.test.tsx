import { describe, expect, test } from "bun:test";
import { shortcut } from "@workbench/sdk";
import {
	type ClientPlugin,
	defineClientCatalog,
	defineClientPlugin,
	type LayoutApi,
	type LayoutProps,
} from "@workbench/sdk/client";
import { LocaleProvider } from "@workbench/ui";
import type { ComponentType, ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";
import { commandName } from "../command-name.ts";
import { clientCatalogSchema } from "./client-catalog.ts";
import {
	type ActivePlugin,
	clientPluginsOf,
	isSamePluginSet,
} from "./client-plugins.ts";
import { runCommand } from "./commands.ts";
import { PluginChunks } from "./plugin-chunks.ts";

const NOTES_CATALOG = defineClientCatalog({
	messages: {
		en: {
			notes: "Notes",
			add: "Add a note",
			list: "Show notes",
			order: "Order",
			newest: "Newest first",
			untitled: "Untitled",
		},
		de: {
			notes: "Notizen",
			add: "Notiz anlegen",
			list: "Notizen zeigen",
			order: "Reihenfolge",
			newest: "Neueste zuerst",
			untitled: "Ohne Titel",
		},
	},
	views: [{ id: "list", title: "notes", regions: ["main", "sidebar"] }],
	commands: [
		{
			kind: "operation",
			id: "addNote",
			title: "add",
			shortcut: shortcut("Alt+Shift+N"),
			operation: "createNote",
		},
		{ kind: "client", id: "showList", title: "list" },
	],
	contributions: [
		{ id: "count", region: "main", place: "toolbar" },
		{ id: "search", region: "main", place: "toolbar", order: -5 },
	],
	settings: [
		{
			key: "noteOrder",
			label: "order",
			choices: [{ value: "newestFirst", label: "newest" }],
		},
	],
});

const NOTES_CODE = defineClientPlugin(NOTES_CATALOG, {
	views: { list: () => <p>The notes</p> },
	commands: {
		addNote: { input: (messages) => ({ title: messages.untitled }) },
		showList: { run: ({ openView }) => openView("list") },
	},
	contributions: {
		count: () => <span>3 notes</span>,
		search: () => <span>Search notes</span>,
	},
});

const CLOCK_CATALOG = defineClientCatalog({
	messages: { en: {}, de: {} },
	contributions: [
		{ id: "time", region: "main", place: "toolbar" },
		{ id: "alarm", region: "main", place: "toolbar", order: 10 },
	],
});

const LAYOUT_CATALOG = defineClientCatalog({
	messages: { en: {}, de: {} },
	layout: true,
});

const LAYOUT_CODE = defineClientPlugin(LAYOUT_CATALOG, {
	layout: ({ user }: LayoutProps) => <main>Layout for {user.name}</main>,
});

const CHUNKS = {
	notes: "/assets/notes-1a2b.js",
	clock: "/assets/clock-3c4d.js",
	layout: "/assets/layout-5e6f.js",
	otherLayout: "/assets/other-layout-7a8b.js",
};

function active(name: string, catalog: unknown, chunk: string): ActivePlugin {
	return {
		name,
		client: {
			catalog: clientCatalogSchema.parse(catalog),
			chunk,
			stylesheet: chunk.replace(/\.js$/, ".css"),
		},
	};
}

const NOTES = active("acme/notes", NOTES_CATALOG, CHUNKS.notes);

const CLOCK = active("acme/clock", CLOCK_CATALOG, CHUNKS.clock);

const LAYOUT = active("acme/layout", LAYOUT_CATALOG, CHUNKS.layout);

const OTHER_LAYOUT = active(
	"acme/other-layout",
	LAYOUT_CATALOG,
	CHUNKS.otherLayout,
);

function chunksServing(served: Readonly<Record<string, ClientPlugin>>) {
	const requested: string[] = [];
	const chunks = new PluginChunks(
		async (chunk) => {
			requested.push(chunk);
			const code = served[chunk];
			if (code === undefined) throw new TypeError(`failed to fetch ${chunk}`);
			return { default: code };
		},
		async (chunk) => {
			throw new TypeError(`failed to fetch ${chunk}`);
		},
		() => {},
	);
	return { chunks, requested };
}

const NOT_FOUND = 404;

const OK = 200;

function chunksFailingWithStatus(status: number) {
	return new PluginChunks(
		async (chunk) => {
			throw new TypeError(`failed to fetch ${chunk}`);
		},
		async () => status,
		() => {},
	);
}

async function markupOf(node: ReactNode): Promise<string> {
	const stream = await renderToReadableStream(
		<LocaleProvider locale="en">{node}</LocaleProvider>,
	);
	await stream.allReady;
	return new Response(stream).text();
}

function rendered(Component: ComponentType | undefined): Promise<string> {
	return Component === undefined
		? Promise.reject(new Error("no component"))
		: markupOf(<Component />);
}

const LAYOUT_API: LayoutApi = {
	Region: () => null,
	openView: () => {},
};

describe("the client parts of the active plugins before their code is loaded", () => {
	test("lists the views with translated titles, the layouts in their order of activation and the commands with their default shortcuts", () => {
		const { chunks, requested } = chunksServing({});

		const plugins = clientPluginsOf(
			[NOTES, OTHER_LAYOUT, LAYOUT],
			chunks,
			"de",
		);

		expect({
			views: plugins.views.map(({ id, title, regions }) => ({
				id,
				title,
				regions,
			})),
			layouts: plugins.layouts.map(({ plugin }) => plugin),
			commands: plugins.commands.map(({ id, title, defaultShortcut }) => ({
				id,
				title,
				defaultShortcut,
			})),
			requested,
		}).toEqual({
			views: [
				{
					id: "acme/notes.list",
					title: "Notizen",
					regions: ["main", "sidebar"],
				},
			],
			layouts: ["acme/other-layout", "acme/layout"],
			commands: [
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
			],
			requested: [],
		});
	});

	test("names the operation of an operation command after its plugin", () => {
		const { chunks } = chunksServing({});

		const [addNote] = clientPluginsOf([NOTES], chunks, "en").commands;

		expect(
			addNote?.action.kind === "operation" && addNote.action.operation,
		).toBe("acme/notes.createNote");
	});

	test("translates the labels a plugin gives its settings and their choices", () => {
		const { chunks } = chunksServing({});

		const { settingLabels } = clientPluginsOf([NOTES], chunks, "de");

		expect(settingLabels).toEqual(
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

	test.each([
		["one order of activation", [CLOCK, NOTES]],
		["the other order of activation", [NOTES, CLOCK]],
	])(
		"orders the region contributions by their order, then by name, in %s",
		(_case, plugins) => {
			const { chunks } = chunksServing({});

			const { contributions } = clientPluginsOf(plugins, chunks, "en");

			expect(
				contributions.map(({ id, region, place }) => ({ id, region, place })),
			).toEqual([
				{ id: "acme/notes.search", region: "main", place: "toolbar" },
				{ id: "acme/clock.time", region: "main", place: "toolbar" },
				{ id: "acme/notes.count", region: "main", place: "toolbar" },
				{ id: "acme/clock.alarm", region: "main", place: "toolbar" },
			]);
		},
	);

	test("shows nothing of an active plugin without a client part", () => {
		const { chunks } = chunksServing({});

		const plugins = clientPluginsOf(
			[{ name: "constructor", client: null }],
			chunks,
			"en",
		);

		expect(plugins).toEqual({
			layouts: [],
			views: [],
			settingLabels: new Map(),
			commands: [],
			contributions: [],
		});
	});
});

describe("the code of a client part", () => {
	test("is loaded for a view once the view renders, and only then", async () => {
		const { chunks, requested } = chunksServing({ [CHUNKS.notes]: NOTES_CODE });
		const [view] = clientPluginsOf([NOTES, CLOCK], chunks, "en").views;
		const before = [...requested];

		const markup = await rendered(view?.component);

		expect({ before, markup, requested }).toEqual({
			before: [],
			markup: expect.stringContaining("The notes"),
			requested: [CHUNKS.notes],
		});
	});

	test("is loaded for a region contribution once it renders", async () => {
		const { chunks, requested } = chunksServing({ [CHUNKS.notes]: NOTES_CODE });
		const [search] = clientPluginsOf([NOTES], chunks, "en").contributions;

		const markup = await rendered(search?.component);

		expect({ markup, requested }).toEqual({
			markup: expect.stringContaining("Search notes"),
			requested: [CHUNKS.notes],
		});
	});

	test("is loaded for the layout once it renders, with the props of the shell", async () => {
		const { chunks, requested } = chunksServing({
			[CHUNKS.layout]: LAYOUT_CODE,
		});
		const [layout] = clientPluginsOf(
			[LAYOUT, OTHER_LAYOUT],
			chunks,
			"en",
		).layouts;
		const Layout = layout?.component;

		const markup =
			Layout === undefined
				? ""
				: await markupOf(
						<Layout
							views={[]}
							user={{ name: "alice" }}
							logOut={() => {}}
							layout={LAYOUT_API}
						/>,
					);

		expect({ markup, requested }).toEqual({
			markup: expect.stringContaining("Layout for <!-- -->alice"),
			requested: [CHUNKS.layout],
		});
	});

	test.each([
		["fails to load", {}],
		["has no component for the view", { [CHUNKS.notes]: LAYOUT_CODE }],
	])(
		"shows in place of the view that the plugin could not be loaded when it %s",
		async (_case, served) => {
			const { chunks } = chunksServing(served);
			const [view] = clientPluginsOf([NOTES], chunks, "en").views;

			const markup = await rendered(view?.component);

			expect(markup).toContain("The plugin could not be loaded.");
		},
	);

	test("shows the failure of one plugin only in place of its own contributions", async () => {
		const { chunks } = chunksServing({ [CHUNKS.notes]: NOTES_CODE });
		const contributions = clientPluginsOf(
			[NOTES, CLOCK],
			chunks,
			"en",
		).contributions;

		const markup = await markupOf(
			contributions.map(({ id, component: Contribution }) => (
				<Contribution key={id} />
			)),
		);

		expect({
			notices: markup.split("The plugin could not be loaded.").length - 1,
			markup,
		}).toEqual({
			notices: 2,
			markup: expect.stringMatching(/Search notes.*3 notes/),
		});
	});

	test("shows in place of the layout that the plugin could not be loaded when its chunk fails", async () => {
		const { chunks } = chunksServing({});
		const [layout] = clientPluginsOf([LAYOUT], chunks, "en").layouts;
		const Layout = layout?.component;

		const markup =
			Layout === undefined
				? ""
				: await markupOf(
						<Layout
							views={[]}
							user={{ name: "alice" }}
							logOut={() => {}}
							layout={LAYOUT_API}
						/>,
					);

		expect(markup).toContain("The plugin could not be loaded.");
	});

	test("gives an operation command the input its code builds from all texts of the plugin", async () => {
		const { chunks } = chunksServing({ [CHUNKS.notes]: NOTES_CODE });
		const [addNote] = clientPluginsOf([NOTES], chunks, "de").commands;

		const input =
			addNote?.action.kind === "operation"
				? await addNote.action.input()
				: null;

		expect(input).toEqual({ title: "Ohne Titel" });
	});

	test("runs a client command with views named after its plugin", async () => {
		const { chunks } = chunksServing({ [CHUNKS.notes]: NOTES_CODE });
		const [, showList] = clientPluginsOf([NOTES], chunks, "en").commands;
		const opened: string[] = [];

		if (showList?.action.kind === "client")
			await showList.action.run({ openView: (view) => opened.push(view) });

		expect(opened).toEqual(["acme/notes.list"]);
	});

	test("fails a client command whose code rejects", async () => {
		const refusal = new Error("the list cannot be shown");
		const catalog = defineClientCatalog({
			messages: { en: { list: "Show the list" }, de: { list: "Liste zeigen" } },
			commands: [{ kind: "client", id: "showList", title: "list" }],
		});
		const code = defineClientPlugin(catalog, {
			commands: { showList: { run: () => Promise.reject(refusal) } },
		});
		const { chunks } = chunksServing({ [CHUNKS.notes]: code });
		const [showList] = clientPluginsOf(
			[active("acme/notes", catalog, CHUNKS.notes)],
			chunks,
			"en",
		).commands;

		const outcome = await Promise.allSettled([
			showList?.action.kind === "client"
				? showList.action.run({ openView: () => {} })
				: Promise.resolve(),
		]);

		expect(outcome).toEqual([{ status: "rejected", reason: refusal }]);
	});

	test.each([
		["fails to load", {}],
		["has no code for the command", { [CHUNKS.notes]: LAYOUT_CODE }],
	])("fails a command whose chunk %s", async (_case, served) => {
		const { chunks } = chunksServing(served);
		const [addNote, showList] = clientPluginsOf([NOTES], chunks, "en").commands;

		const outcomes = await Promise.allSettled([
			addNote?.action.kind === "operation"
				? addNote.action.input()
				: Promise.resolve(),
			showList?.action.kind === "client"
				? showList.action.run({ openView: () => {} })
				: Promise.resolve(),
		]);

		expect(outcomes.map(({ status }) => status)).toEqual([
			"rejected",
			"rejected",
		]);
	});

	test.each([
		[
			"is missing after a release",
			NOT_FOUND,
			["chunk_missing", "chunk_missing"],
			0,
		],
		["fails to load", OK, ["failed", "failed"], 2],
	])(
		"reports the outcome of a command whose chunk %s and reports only a failed chunk as a defect",
		async (_case, status, expectedOutcomes, reports) => {
			const [addNote, showList] = clientPluginsOf(
				[NOTES],
				chunksFailingWithStatus(status),
				"en",
			).commands;
			const reported: unknown[] = [];
			const runner = {
				shell: { openView: () => {} },
				callOperation: async () => {},
				reportError: (error: unknown) => reported.push(error),
			};

			const outcomes = await Promise.all(
				[addNote, showList].map((command) =>
					command === undefined
						? Promise.resolve("absent")
						: runCommand(command, runner),
				),
			);

			expect({ outcomes, reports: reported.length }).toEqual({
				outcomes: expectedOutcomes,
				reports,
			});
		},
	);

	test("requests a chunk again for a command after it failed to load", async () => {
		const { chunks, requested } = chunksServing({});
		const [, showList] = clientPluginsOf([NOTES], chunks, "en").commands;
		const run = () =>
			showList?.action.kind === "client"
				? showList.action.run({ openView: () => {} })
				: Promise.resolve();

		await Promise.allSettled([run()]);
		await Promise.allSettled([run()]);

		expect(requested).toEqual([CHUNKS.notes, CHUNKS.notes]);
	});
});

describe("the plugin set a shell loaded", () => {
	test.each([
		["the same plugins in the same order", [NOTES, LAYOUT], true],
		["one plugin more", [NOTES, LAYOUT, CLOCK], false],
		["one plugin less", [LAYOUT], false],
		["another plugin instead of one", [CLOCK, LAYOUT], false],
		[
			"a plugin with another client chunk",
			[active("acme/notes", NOTES_CATALOG, "/assets/notes-9f9f.js"), LAYOUT],
			false,
		],
		[
			"a plugin without its client part",
			[{ name: "acme/notes", client: null }, LAYOUT],
			false,
		],
	])("compared with %s is the same: %p", (_case, active, isSame) => {
		expect(isSamePluginSet([NOTES, LAYOUT], active)).toBe(isSame);
	});
});
