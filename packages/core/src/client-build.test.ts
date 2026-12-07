import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ShellRelease } from "./client/shell-release.ts";
import { buildClient, ClientBuildError } from "./client-build.ts";

const BUILD_TIMEOUT_MS = 60_000;

const NOTES_CODE = "code of the notes plugin";

const TASKS_CODE = "code of the tasks plugin";

const NOTES_CATALOG = `import en from "./en.json";

export default {
	messages: {
		en,
		de: { notes: "Notizen", createNote: "Notiz anlegen", untitled: "Ohne Titel" },
	},
	views: [{ id: "notes", title: "notes", regions: ["main", "sidebar"] }],
	commands: [
		{
			kind: "operation",
			id: "createNote",
			title: "createNote",
			shortcut: "Alt+N",
			operation: "createNote",
		},
	],
	contributions: [{ id: "badge", region: "main", place: "toolbar" }],
	settings: [
		{ key: "sort", label: "sortBy", choices: [{ value: "title", label: "byTitle" }] },
	],
};
`;

const NOTES_TEXTS = {
	notes: "Notes",
	createNote: "Create a note",
	sortBy: "Sort by",
	byTitle: "Title",
	untitled: "Untitled",
};

const catalogsSchema = z.record(
	z.string(),
	z.object({ catalog: z.unknown(), chunk: z.string() }),
);

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

type ClientPackage = {
	readonly directory: string;
	readonly pluginId: string;
	readonly code: string;
	readonly catalog: string;
	readonly files?: Readonly<Record<string, string>>;
};

async function writeClientPackage(
	packagesDirectory: string,
	{ directory, pluginId, code, catalog, files = {} }: ClientPackage,
): Promise<void> {
	const root = join(packagesDirectory, directory);
	await mkdir(join(root, "src", "client"), { recursive: true });
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({
			name: `@fixture/${directory}`,
			version: "1.0.0",
			workbench: {
				plugin: {
					name: pluginId,
					entry: "./src/plugin.ts",
					client: "./src/client/index.ts",
					catalog: "./src/client/catalog.ts",
				},
			},
		}),
	);
	await writeFile(
		join(root, "src", "client", "index.ts"),
		`export default { code: ${JSON.stringify(code)} };\n`,
	);
	await writeFile(join(root, "src", "client", "catalog.ts"), catalog);
	for (const [name, content] of Object.entries(files))
		await writeFile(join(root, "src", "client", name), content);
}

const SHARED_MODULES = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"@workbench/ui",
	"@workbench/sdk/client",
];

const importMapSchema = z.object({ imports: z.record(z.string(), z.string()) });

function importMapOf(page: string): Readonly<Record<string, string>> {
	const [, json = ""] =
		/<script type="importmap">(.*?)<\/script>/s.exec(page) ?? [];
	return importMapSchema.parse(JSON.parse(json)).imports;
}

async function fileText(directory: string, path: string): Promise<string> {
	return Bun.file(join(directory, path)).text();
}

async function readCatalogs(outputDirectory: string) {
	return catalogsSchema.parse(
		JSON.parse(await fileText(outputDirectory, "catalogs.json")),
	);
}

let outputDirectory = "";
let release: ShellRelease;

beforeAll(async () => {
	const packagesDirectory = await temporaryDirectory("workbench-packages-");
	await writeClientPackage(packagesDirectory, {
		directory: "plugin-notes",
		pluginId: "acme/notes",
		code: NOTES_CODE,
		catalog: NOTES_CATALOG,
		files: { "en.json": JSON.stringify(NOTES_TEXTS) },
	});
	await writeClientPackage(packagesDirectory, {
		directory: "plugin-tasks",
		pluginId: "acme/tasks",
		code: TASKS_CODE,
		catalog:
			'export default { messages: { en: { tasks: "Tasks" }, de: { tasks: "Aufgaben" } }, layout: true };\n',
	});
	outputDirectory = await temporaryDirectory("workbench-client-");
	release = await buildClient({ packagesDirectory, outputDirectory });
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

describe("the client build", () => {
	test("writes the catalog of each client part next to the page, with the texts the catalog names", async () => {
		const catalogs = await readCatalogs(outputDirectory);

		expect(Object.keys(catalogs).sort()).toEqual(["acme/notes", "acme/tasks"]);
		expect(catalogs["acme/notes"]?.catalog).toEqual({
			messages: {
				en: {
					notes: "Notes",
					createNote: "Create a note",
					sortBy: "Sort by",
					byTitle: "Title",
				},
				de: { notes: "Notizen", createNote: "Notiz anlegen" },
			},
			views: [{ id: "notes", title: "notes", regions: ["main", "sidebar"] }],
			commands: [
				{
					kind: "operation",
					id: "createNote",
					title: "createNote",
					shortcut: "Alt+N",
					operation: "createNote",
				},
			],
			contributions: [
				{ id: "badge", region: "main", place: "toolbar", order: 0 },
			],
			settings: [
				{
					key: "sort",
					label: "sortBy",
					choices: [{ value: "title", label: "byTitle" }],
				},
			],
			layout: false,
		});
		expect(catalogs["acme/tasks"]?.catalog).toEqual({
			messages: { en: {}, de: {} },
			views: [],
			commands: [],
			contributions: [],
			settings: [],
			layout: true,
		});
	});

	test("names for each client part the chunk under /assets/ that holds its code", async () => {
		const catalogs = await readCatalogs(outputDirectory);

		const notesChunk = catalogs["acme/notes"]?.chunk ?? "";
		const tasksChunk = catalogs["acme/tasks"]?.chunk ?? "";

		expect(notesChunk).toStartWith("/assets/");
		expect(await fileText(outputDirectory, notesChunk)).toContain(NOTES_CODE);
		expect(await fileText(outputDirectory, notesChunk)).not.toContain(
			TASKS_CODE,
		);
		expect(await fileText(outputDirectory, tasksChunk)).toContain(TASKS_CODE);
	});

	test("lists the chunks of the client parts as plugin files of the release, apart from the files of the shell", async () => {
		const catalogs = await readCatalogs(outputDirectory);
		const chunks = Object.values(catalogs).map(({ chunk }) => chunk);

		expect(release.pluginFiles).toEqual(expect.arrayContaining(chunks));
		expect(release.files).not.toEqual(expect.arrayContaining([chunks[0]]));
		expect(release.files).not.toEqual(expect.arrayContaining([chunks[1]]));
	});

	test("lists the script, stylesheet, theme hint and icons of the page as files of the shell", async () => {
		const page = await fileText(outputDirectory, "index.html");
		const referenced = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
			.map(([, path]) => path)
			.concat(
				[
					...(await fileText(outputDirectory, "manifest.webmanifest")).matchAll(
						/"src":"(\/assets\/[^"]+)"/g,
					),
				].map(([, path]) => path),
			);

		expect(referenced).toHaveLength(5);
		expect(release.files).toEqual(expect.arrayContaining(referenced));
	});

	test("maps each module it shares with plugin chunks to a file of the shell in an import map", async () => {
		const imports = importMapOf(await fileText(outputDirectory, "index.html"));

		expect(Object.keys(imports).sort()).toEqual([...SHARED_MODULES].sort());
		expect(release.files).toEqual(
			expect.arrayContaining(Object.values(imports)),
		);
	});

	test("shares react with the named exports a plugin chunk imports from it", async () => {
		const imports = importMapOf(await fileText(outputDirectory, "index.html"));

		const react: unknown = await import(
			join(outputDirectory, imports.react ?? "")
		);

		expect(react).toMatchObject({
			useState: expect.any(Function),
			createElement: expect.any(Function),
			default: expect.objectContaining({ useState: expect.any(Function) }),
		});
	});

	test("keeps no code of a client part in the files of the shell", async () => {
		const shellScripts = release.files.filter((path) => path.endsWith(".js"));

		const texts = await Promise.all(
			shellScripts.map((path) => fileText(outputDirectory, path)),
		);

		expect(texts.join("\n")).not.toContain(NOTES_CODE);
		expect(texts.join("\n")).not.toContain(TASKS_CODE);
	});

	test("lists every file of the release either as a file of the shell or as a plugin file", async () => {
		const assets = (await readdir(join(outputDirectory, "assets"))).map(
			(asset) => `/assets/${asset}`,
		);

		expect([...release.files, ...release.pluginFiles].sort()).toEqual(
			["/manifest.webmanifest", ...assets].sort(),
		);
	});

	test(
		"fails on a catalog the schema rejects and names the plugin",
		async () => {
			const packagesDirectory = await temporaryDirectory("workbench-packages-");
			await writeClientPackage(packagesDirectory, {
				directory: "plugin-notes",
				pluginId: "acme/notes",
				code: NOTES_CODE,
				catalog:
					'export default { messages: { en: {}, de: {} }, views: [{ id: "notes", title: "notes", regions: [] }] };\n',
			});

			const build = buildClient({
				packagesDirectory,
				outputDirectory: await temporaryDirectory("workbench-client-"),
			});

			await expect(build).rejects.toBeInstanceOf(ClientBuildError);
			await expect(build).rejects.toThrow(/acme\/notes/);
		},
		BUILD_TIMEOUT_MS,
	);

	test(
		"fails on a catalog module that throws when it is read",
		async () => {
			const packagesDirectory = await temporaryDirectory("workbench-packages-");
			await writeClientPackage(packagesDirectory, {
				directory: "plugin-notes",
				pluginId: "acme/notes",
				code: NOTES_CODE,
				catalog: 'throw new Error("no catalog here");\n',
			});

			const build = buildClient({
				packagesDirectory,
				outputDirectory: await temporaryDirectory("workbench-client-"),
			});

			await expect(build).rejects.toBeInstanceOf(ClientBuildError);
		},
		BUILD_TIMEOUT_MS,
	);
});
