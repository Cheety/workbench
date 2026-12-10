import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { type Browser, chromium, type Page, type Request } from "playwright";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import {
	type ClientAssets,
	clientResponse,
	loadClientAssets,
	pluginFileResponse,
} from "./client-assets.ts";
import { buildClient } from "./client-build.ts";
import type { LoadedPlugins } from "./plugin-artifacts.ts";
import { loadEveryOfferedPlugin } from "./testing/offered-plugins.ts";

const PLUGIN_COUNT = 200;

const PUBLISHER = "budget";

const LAYOUT_PLUGIN = `${PUBLISHER}/layout`;

const NAVIGATION_LABEL = "Views";

const MAX_SCRIPT_REQUESTS_AT_START = 10;

const MAX_SCRIPT_BYTES_FOR_ALL_PLUGINS = 49_152;

const MAX_REQUESTS_AT_START = 20;

const MAX_BYTES_FOR_ALL_PLUGINS = 120_000;

const SETUP_TIMEOUT_MS = 300_000;

const UNTIL_IDLE =
	"new Promise((resolve) => requestIdleCallback(() => resolve(true)))";

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const CORE_DEPENDENCIES = join(import.meta.dir, "..", "node_modules");

type ClientPartTemplate = {
	readonly declaration: Readonly<Record<string, string>>;
	readonly files: Readonly<Record<string, string>>;
};

const temporaryDirectories: string[] = [];
let browser: Browser | undefined;
let client: ClientAssets | null = null;
let startWithLayoutOnly: StartRequests = {
	scripts: [],
	all: [],
	pluginChunks: [],
};
let startWithAllPlugins: StartRequests = {
	scripts: [],
	all: [],
	pluginChunks: [],
};

type StartRequests = {
	readonly scripts: readonly number[];
	readonly all: readonly number[];
	readonly pluginChunks: readonly string[];
};

function measuredPluginId(index: number): string {
	return `${PUBLISHER}/plugin-${String(index).padStart(3, "0")}`;
}

function measuredViewTitle(index: number): string {
	return `Measured view ${String(index).padStart(3, "0")}`;
}

function measuredClientPart(index: number): ClientPartTemplate {
	const title = measuredViewTitle(index);
	return {
		declaration: CLIENT_PART_DECLARATION,
		files: {
			"src/client/catalog.ts": `import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({
	messages: {
		en: { viewTitle: ${JSON.stringify(title)}, commandTitle: ${JSON.stringify(`Open ${title}`)} },
		de: { viewTitle: ${JSON.stringify(title)}, commandTitle: ${JSON.stringify(`${title} öffnen`)} },
	},
	views: [{ id: "overview", title: "viewTitle", regions: ["sidebar"] }],
	commands: [{ kind: "client", id: "openOverview", title: "commandTitle" }],
	contributions: [{ id: "badge", region: "sidebar", place: "header" }],
});
`,
			"src/client/index.tsx": `import { defineClientPlugin } from "@workbench/sdk/client";
import catalog from "./catalog.ts";

function MeasuredView() {
	return <p>{${JSON.stringify(`${title} content`)}}</p>;
}

function MeasuredBadge() {
	return <span>{${JSON.stringify(`${title} badge`)}}</span>;
}

export default defineClientPlugin(catalog, {
	views: { overview: MeasuredView },
	commands: { openOverview: { run: ({ openView }) => openView("overview") } },
	contributions: { badge: MeasuredBadge },
});
`,
		},
	};
}

function layoutClientPart(): ClientPartTemplate {
	return {
		declaration: CLIENT_PART_DECLARATION,
		files: {
			"src/client/catalog.ts": `import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({ messages: { en: {}, de: {} }, layout: true });
`,
			"src/client/index.tsx": `import { defineClientPlugin, type LayoutProps } from "@workbench/sdk/client";
import catalog from "./catalog.ts";

function MeasuredLayout({ views, layout }: LayoutProps) {
	const { Region } = layout;
	return (
		<div>
			<nav aria-label=${JSON.stringify(NAVIGATION_LABEL)}>
				<ul>
					{views.map((view) => (
						<li key={view.id}>
							<button type="button" onClick={() => layout.openView(view.id)}>{view.title}</button>
						</li>
					))}
				</ul>
			</nav>
			<main>
				<Region region="main" />
			</main>
		</div>
	);
}

export default defineClientPlugin(catalog, { layout: MeasuredLayout });
`,
		},
	};
}

const CLIENT_PART_DECLARATION = {
	client: "./src/client/index.tsx",
	catalog: "./src/client/catalog.ts",
};

async function writePluginPackage(
	packagesDirectory: string,
	pluginId: string,
	{ declaration, files }: ClientPartTemplate,
): Promise<void> {
	const directory = join(packagesDirectory, pluginId.replace("/", "--"));
	const server = `import { definePlugin } from "@workbench/sdk";

export default definePlugin({ manifest: { name: ${JSON.stringify(pluginId)} } });
`;
	const packageJson = {
		name: `@${pluginId}`,
		version: "0.1.0",
		private: true,
		type: "module",
		workbench: {
			plugin: { name: pluginId, entry: "./src/plugin.ts", ...declaration },
		},
	};
	await Bun.write(join(directory, "package.json"), JSON.stringify(packageJson));
	await Bun.write(join(directory, "src", "plugin.ts"), server);
	for (const [path, content] of Object.entries(files))
		await Bun.write(join(directory, path), content);
}

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

function instanceAnswer(
	path: string,
	activePlugins: readonly string[],
	pluginClients: LoadedPlugins["clients"],
): Response {
	const answers: Readonly<Record<string, unknown>> = {
		"/api/session": {
			user: { name: "alice" },
			csrfToken: "budget",
			isInstanceAdmin: false,
		},
		"/api/plugins": {
			plugins: activePlugins.map((name) => ({
				name,
				client: pluginClients.get(name),
			})),
		},
		"/api/operations/core.listOverrides": { overrides: [] },
		"/api/operations/core.listWorkspaces": { workspaces: [], nextCursor: null },
		"/api/operations/core.listPersonalSettings": {
			settings: [],
			nextCursor: null,
		},
		"/api/operations/core.listShortcuts": { shortcuts: [] },
	};
	return Object.hasOwn(answers, path)
		? Response.json(answers[path])
		: Response.json({ code: "not_found" }, { status: 404 });
}

async function transferredBytesOf(request: Request): Promise<number> {
	return (await request.sizes()).responseBodySize;
}

async function writePluginPackages(
	packagesDirectory: string,
	measuredPlugins: readonly string[],
): Promise<void> {
	await writePluginPackage(
		packagesDirectory,
		LAYOUT_PLUGIN,
		layoutClientPart(),
	);
	for (const [index, pluginId] of measuredPlugins.entries())
		await writePluginPackage(
			packagesDirectory,
			pluginId,
			measuredClientPart(index + 1),
		);
}

function serveBuiltClient(
	shell: ClientAssets,
	builtIn: LoadedPlugins,
	activePlugins: readonly string[],
): Server<undefined> {
	return Bun.serve({
		port: 0,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			return (
				clientResponse(shell, pathname) ??
				pluginFileResponse(builtIn.files, pathname) ??
				instanceAnswer(pathname, activePlugins, builtIn.clients)
			);
		},
	});
}

function chunksOfPluginsBesideLayout(
	builtIn: LoadedPlugins,
): ReadonlySet<string> {
	return new Set(
		[...builtIn.clients]
			.filter(([plugin]) => plugin !== LAYOUT_PLUGIN)
			.map(([, { chunk }]) => chunk),
	);
}

async function untilSettled(
	page: Page,
	requests: readonly Request[],
): Promise<void> {
	let settled = -1;
	while (settled !== requests.length) {
		settled = requests.length;
		await page.evaluate(UNTIL_IDLE);
		await Promise.all(requests.map((request) => request.sizes()));
	}
}

async function requestsAtStart(
	url: URL,
	measuredPluginCount: number,
	foreignChunks: ReadonlySet<string>,
): Promise<StartRequests> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({
		locale: "en-US",
		serviceWorkers: "block",
	});
	try {
		const page = await context.newPage();
		const requests: Request[] = [];
		page.on("request", (request) => {
			requests.push(request);
		});
		await page.goto(url.href);
		const navigation = page.getByRole("navigation", {
			name: NAVIGATION_LABEL,
		});
		await navigation.waitFor({ state: "attached" });
		const listed = await navigation.getByRole("button").count();
		if (listed !== measuredPluginCount)
			throw new Error(
				`the navigation lists ${listed} views instead of ${measuredPluginCount}`,
			);
		await untilSettled(page, requests);
		const scripts = requests.filter(
			(request) => request.resourceType() === "script",
		);
		return {
			scripts: await Promise.all(scripts.map(transferredBytesOf)),
			all: await Promise.all(requests.map(transferredBytesOf)),
			pluginChunks: requests
				.map((request) => new URL(request.url()).pathname)
				.filter((path) => foreignChunks.has(path)),
		};
	} finally {
		await context.close();
	}
}

async function measureStart(
	measuredPluginCount: number,
): Promise<StartRequests> {
	if (client === null) throw new Error("the client build is incomplete");
	const root = await temporaryDirectory("workbench-start-budget-");
	const packagesDirectory = join(root, "packages");
	const sourcesDirectory = join(root, "sources");
	await mkdir(packagesDirectory);
	await Bun.write(
		join(root, "package.json"),
		JSON.stringify({ private: true, workspaces: ["packages/*"] }),
	);
	await symlink(CORE_DEPENDENCIES, join(root, "node_modules"), "dir");
	const measuredPlugins = Array.from(
		{ length: measuredPluginCount },
		(_, index) => measuredPluginId(index + 1),
	);
	await writePluginPackages(packagesDirectory, measuredPlugins);
	expect(
		await buildBuiltInSource({ repository: root, sourcesDirectory }),
	).toEqual({ built: true });
	const builtIn = await loadEveryOfferedPlugin({
		sourcesDirectory,
		cacheDirectory: join(root, "plugin-cache"),
	});
	const server = serveBuiltClient(client, builtIn, [
		LAYOUT_PLUGIN,
		...measuredPlugins,
	]);
	try {
		return await requestsAtStart(
			server.url,
			measuredPluginCount,
			chunksOfPluginsBesideLayout(builtIn),
		);
	} finally {
		await server.stop(true);
	}
}

function sumOf(bytes: readonly number[]): number {
	return bytes.reduce((sum, each) => sum + each, 0);
}

beforeAll(async () => {
	const clientDirectory = await temporaryDirectory("workbench-client-");
	const build = await buildClient({ outputDirectory: clientDirectory });
	expect(build).toMatchObject({ built: true });
	client = await loadClientAssets(clientDirectory);
	browser = await chromium.launch();
	startWithLayoutOnly = await measureStart(0);
	startWithAllPlugins = await measureStart(PLUGIN_COUNT);
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

describe(`the start of the shell with ${PLUGIN_COUNT} active plugins`, () => {
	test(
		"loads the chunk of no plugin but the active layout",
		() => {
			expect(startWithAllPlugins.pluginChunks).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"requests only the scripts of the shell and the active layout",
		() => {
			expect(startWithAllPlugins.scripts.length).toBeLessThanOrEqual(
				MAX_SCRIPT_REQUESTS_AT_START,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"transfers no more script bytes than the shell and the active layout need",
		() => {
			const bytes = sumOf(startWithAllPlugins.scripts);

			expect(bytes).toBeLessThanOrEqual(
				sumOf(startWithLayoutOnly.scripts) + MAX_SCRIPT_BYTES_FOR_ALL_PLUGINS,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"makes no request per plugin",
		() => {
			expect(startWithAllPlugins.all.length).toBeLessThanOrEqual(
				MAX_REQUESTS_AT_START,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"transfers no more bytes than the shell, the active layout and the catalogs need",
		() => {
			const bytes = sumOf(startWithAllPlugins.all);

			expect(bytes).toBeLessThanOrEqual(
				sumOf(startWithLayoutOnly.all) + MAX_BYTES_FOR_ALL_PLUGINS,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
