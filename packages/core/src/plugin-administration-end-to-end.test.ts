import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import axe from "axe-core";
import type { Subprocess } from "bun";
import {
	type Browser,
	chromium,
	type Locator,
	type Page,
	type Route,
} from "playwright";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { type FakeSource, startFakeSource } from "./testing/fake-source.ts";
import { markActivePlugins } from "./testing/installed-plugins.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";
import { tarball } from "./testing/tarballs.ts";

const BUILD_CLIENT = new URL("./build-client.ts", import.meta.url).pathname;
const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;
const MAIN = new URL("./main.ts", import.meta.url).pathname;
const PACKAGES = new URL("../../", import.meta.url).pathname;
const BUILD_CLI = join(PACKAGES, "build", "src", "cli.ts");

type ShellUser = { readonly name: string; readonly password: string };

const INSTANCE_ADMIN: ShellUser = {
	name: "dave",
	password: "correct staple battery horse",
};

const USER: ShellUser = {
	name: "alice",
	password: "correct horse battery staple",
};

const LAYOUT = "workbench/default-layout";

const REFERENCE = "workbench/reference";

const GALLERY = "acme/gallery";

const GALLERY_VERSION = "1.0.0";

const GALLERY_INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

const SOURCE_FILE = "workbench-source.json";

const MOVED_SOURCE_FILE = "moved/workbench-source.json";

const GALLERY_OFFER = JSON.stringify({
	format: 1,
	publisher: "acme",
	plugins: [
		{
			id: GALLERY,
			version: GALLERY_VERSION,
			description: "Pictures in a grid",
			requires: { "acme/maps": "^1.0.0" },
			optional: { "acme/tags": "^2.0.0" },
			artifact: {
				url: "https://example.org/acme/plugins/acme-gallery-1.0.0.tar.gz",
				sha256: "0".repeat(64),
			},
		},
	],
	signature: null,
});

const PRIVATE_OFFER = JSON.stringify({
	format: 1,
	publisher: "globex",
	plugins: [],
	signature: null,
});

const PRIVATE_SOURCE_TOKEN = "globex-read-token";

const NOTES = "acme/notes";

const NOTES_VERSION = "1.0.0";

const NOTES_ARTIFACT = "acme-notes-1.0.0.tar.gz";

const NOTES_HEADING = "Notes of acme";

const NOTES_FONT_SIZE = "37px";

const NOTES_PLUGIN: Readonly<Record<string, string>> = {
	"package.json": JSON.stringify({
		name: "@acme/plugin-notes",
		version: NOTES_VERSION,
		description: "Notes with a counter",
		type: "module",
		workbench: {
			plugin: {
				name: NOTES,
				entry: "./src/plugin.ts",
				client: "./src/client/index.tsx",
				catalog: "./src/client/catalog.ts",
			},
		},
	}),
	"src/plugin.ts": `import { definePlugin } from "@workbench/sdk";

export default definePlugin({ manifest: { name: "${NOTES}" } });
`,
	"src/client/catalog.ts": `import { defineClientCatalog } from "@workbench/sdk/client";

export default defineClientCatalog({
	messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
});
`,
	"src/client/index.tsx": `import { defineClientPlugin } from "@workbench/sdk/client";
import { useState } from "react";
import catalog from "./catalog.ts";

function Notes() {
	const [count, setCount] = useState(0);
	return (
		<section>
			<h2 className="text-[${NOTES_FONT_SIZE}]">${NOTES_HEADING}</h2>
			<button type="button" onClick={() => setCount(count + 1)}>Counted {count}</button>
		</section>
	);
}

export default defineClientPlugin(catalog, { views: { notes: Notes } });
`,
};

const PLUGIN_ADMINISTRATION = "?page=plugins";

const PLUGIN_FILES = /\/plugins\//;

const PLUGIN_LIST = /\/api\/plugins$/;

const UPDATES_CHECK = "**/api/operations/core.checkForUpdates";

const PLUGIN_DEACTIVATION = "**/api/operations/core.deactivatePlugin";

const INSTALLED_PLUGINS = "**/api/operations/core.listInstalledPlugins";

const SOURCE_TOKEN_CHANGE = "**/api/operations/core.changeSourceToken";

const PRIVATE_SOURCE_ADDITION = "**/api/operations/core.addPrivateSource";

const SOURCE_REMOVAL = "**/api/operations/core.removeSource";

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const SETUP_TIMEOUT_MS = 120_000;

const BROWSER_TEST_TIMEOUT_MS = 60_000;

const RESTART_TIMEOUT_MS = 30_000;

const INSTALL_TEST_TIMEOUT_MS = 180_000;

const REACT_ITSELF =
	"React.Children.only expected to receive a single React element child.";

const PLUGIN_CHUNK = /^\/plugins\/[0-9a-f]{16}\/[^/]+\.js$/;

const importMapSchema = z.record(z.string(), z.string());

const logEntrySchema = z.looseObject({ message: z.string() });

const createdUserSchema = z.object({ user: z.string() });

const violationsSchema = z.array(
	z.object({ id: z.string(), nodes: z.array(z.unknown()) }),
);

type RunningInstance = {
	readonly database: FreshDatabase;
	readonly instanceAdminId: string;
	readonly port: number;
	readonly url: string;
	process: Subprocess<"ignore", "pipe", "pipe">;
};

let clientDirectory: string | undefined;
let sourcesDirectory: string | undefined;
let pluginCacheDirectory: string | undefined;
const fixtureDirectories: string[] = [];
let browser: Browser | undefined;
const instances: RunningInstance[] = [];
const fakeSources: FakeSource[] = [];

async function runToSuccess(
	command: readonly string[],
	env: Record<string, string>,
	stdin: string,
): Promise<string> {
	const run = Bun.spawn([...command], {
		env: { PATH: process.env.PATH ?? "", ...env },
		stdin: new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		run.exited,
		new Response(run.stdout).text(),
		new Response(run.stderr).text(),
	]);
	if (exitCode !== 0)
		throw new Error(
			`${command.join(" ")} exited with ${exitCode}: ${stdout}${stderr}`,
		);
	return stdout;
}

async function untilInstanceStarted(
	stream: ReadableStream<Uint8Array>,
): Promise<number> {
	const decoder = new TextDecoder();
	let buffered = "";
	let port: number | undefined;
	for await (const chunk of stream) {
		buffered += decoder.decode(chunk, { stream: true });
		const lines = buffered.split("\n");
		buffered = lines.pop() ?? "";
		for (const line of lines) {
			const entry = logEntrySchema.parse(JSON.parse(line));
			if (entry.message === "server started")
				port = z.number().int().parse(entry.port);
			if (entry.message === "instance started" && port !== undefined)
				return port;
		}
	}
	throw new Error(`the log ended before "instance started": ${buffered}`);
}

async function createUserIn(
	database: FreshDatabase,
	user: ShellUser,
): Promise<string> {
	return createdUserSchema.parse(
		JSON.parse(
			await runToSuccess(
				[process.execPath, CREATE_USER, "--name", user.name],
				{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
				`${user.password}\n`,
			),
		),
	).user;
}

function spawnInstance(
	database: FreshDatabase,
	instanceAdminId: string,
	port: number,
): Subprocess<"ignore", "pipe", "pipe"> {
	if (
		clientDirectory === undefined ||
		sourcesDirectory === undefined ||
		pluginCacheDirectory === undefined
	)
		throw new Error("the client or the built-in sources are missing");
	return Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: String(port),
			CLIENT_DIRECTORY: clientDirectory,
			BUILT_IN_SOURCES_DIRECTORY: sourcesDirectory,
			PLUGIN_CACHE_DIRECTORY: pluginCacheDirectory,
			INSTANCE_ADMIN_USERS: instanceAdminId,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
}

type PreparedDatabase = {
	readonly database: FreshDatabase;
	readonly instanceAdminId: string;
};

async function prepareDatabase(
	active: readonly string[],
): Promise<PreparedDatabase> {
	if (sourcesDirectory === undefined)
		throw new Error("the built-in sources are missing");
	const database = await createFreshDatabase();
	const instanceAdminId = await createUserIn(database, INSTANCE_ADMIN);
	await createUserIn(database, USER);
	await markActivePlugins(database, sourcesDirectory, active);
	return { database, instanceAdminId };
}

function galleryArtifact(): Uint8Array {
	return galleryArtifactUsing({});
}

function galleryArtifactUsing(
	optional: Readonly<Record<string, string>>,
): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version: GALLERY_VERSION,
		essential: false,
		optional,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `import { definePlugin } from "@workbench/sdk";\nexport default definePlugin({ manifest: { name: "${GALLERY}", requires: { "acme/maps": "^1.0.0" } } });\n`,
		},
	]);
}

async function markActiveGalleryRequiringMissingMaps(
	database: FreshDatabase,
): Promise<void> {
	const artifact = galleryArtifact();
	await database.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES ('acme', 'gallery', ${GALLERY_VERSION}, ${sha256Of(artifact)}, 'built_in', true, ${artifact}, ${GALLERY_INSTALLED_AT})`;
}

async function installInactiveGalleryUsing(
	database: FreshDatabase,
	optional: Readonly<Record<string, string>>,
): Promise<void> {
	const artifact = galleryArtifactUsing(optional);
	await database.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES ('acme', 'gallery', ${GALLERY_VERSION}, ${sha256Of(artifact)}, 'built_in', false, ${artifact}, ${GALLERY_INSTALLED_AT})`;
}

async function installGalleryFromItsSource(
	database: FreshDatabase,
): Promise<void> {
	const artifact = galleryArtifact();
	await database.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, source_id, active, artifact, installed_at)
		SELECT 'acme', 'gallery', ${GALLERY_VERSION}, ${sha256Of(artifact)}, 'added', id, false, ${artifact}, ${GALLERY_INSTALLED_AT}
		FROM core.plugin_sources WHERE publisher = 'acme'`;
}

async function linkInstalledPackages(root: string): Promise<void> {
	const installed: Readonly<Record<string, string>> = {
		"@workbench/sdk": join(PACKAGES, "sdk"),
		"@workbench/ui": join(PACKAGES, "ui"),
		react: dirname(
			Bun.resolveSync("react/package.json", join(PACKAGES, "ui", "src")),
		),
		"react-dom": dirname(
			Bun.resolveSync("react-dom/package.json", join(PACKAGES, "core", "src")),
		),
	};
	for (const [name, target] of Object.entries(installed)) {
		const link = join(root, "node_modules", name);
		await mkdir(dirname(link), { recursive: true });
		await symlink(await realpath(target), link, "dir");
	}
}

async function fixtureDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	fixtureDirectories.push(directory);
	return directory;
}

async function startNotesSource(): Promise<FakeSource> {
	const source = startFakeSource();
	fakeSources.push(source);
	const repository = await fixtureDirectory("workbench-publisher-");
	const output = await fixtureDirectory("workbench-release-");
	await Bun.write(
		join(repository, "package.json"),
		JSON.stringify({ name: "acme", private: true, workspaces: ["packages/*"] }),
	);
	await linkInstalledPackages(repository);
	for (const [path, content] of Object.entries(NOTES_PLUGIN))
		await Bun.write(join(repository, "packages", "notes", path), content);
	await runToSuccess(
		[
			process.execPath,
			BUILD_CLI,
			"--repository",
			repository,
			"--output",
			output,
			"--base-url",
			source.urlOf("").href,
		],
		{},
		"",
	);
	await source.serveDirectory(output);
	return source;
}

async function digestServedBy(
	source: FakeSource,
	path: string,
): Promise<string> {
	return sha256Of(
		new Uint8Array(await (await fetch(source.urlOf(path))).arrayBuffer()),
	);
}

type FetchedScript = { readonly path: string; readonly source: string };

function recordScripts(page: Page): Promise<FetchedScript>[] {
	const scripts: Promise<FetchedScript>[] = [];
	page.on("response", (response) => {
		if (response.request().resourceType() !== "script") return;
		const path = new URL(response.url()).pathname;
		scripts.push(response.text().then((source) => ({ path, source })));
	});
	return scripts;
}

async function notesChunksIn(
	scripts: readonly Promise<FetchedScript>[],
): Promise<readonly string[]> {
	return (await Promise.all(scripts))
		.filter(({ source }) => source.includes(NOTES_HEADING))
		.map(({ path }) => path);
}

function startGallerySource(): FakeSource {
	const source = startFakeSource();
	fakeSources.push(source);
	source.serve(SOURCE_FILE, GALLERY_OFFER);
	return source;
}

function startPrivateSource(): FakeSource {
	const source = startFakeSource();
	fakeSources.push(source);
	source.serve(SOURCE_FILE, PRIVATE_OFFER);
	source.requireToken(PRIVATE_SOURCE_TOKEN);
	return source;
}

async function submitPrivateSource(page: Page, url: URL): Promise<void> {
	await page.getByLabel("URL of a workbench-source.json").fill(url.href);
	await page.getByLabel("Token (optional)").fill(PRIVATE_SOURCE_TOKEN);
	await page.getByLabel("Token (optional)").press("Enter");
}

async function startOn({
	database,
	instanceAdminId,
}: PreparedDatabase): Promise<RunningInstance> {
	const started = spawnInstance(database, instanceAdminId, 0);
	const port = await untilInstanceStarted(started.stdout);
	const instance: RunningInstance = {
		database,
		instanceAdminId,
		port,
		url: `http://localhost:${port}/`,
		process: started,
	};
	instances.push(instance);
	return instance;
}

async function startInstance(
	active: readonly string[],
): Promise<RunningInstance> {
	return startOn(await prepareDatabase(active));
}

async function startAgainOnceEnded(instance: RunningInstance): Promise<void> {
	expect(await instance.process.exited).toBe(0);
	instance.process = spawnInstance(
		instance.database,
		instance.instanceAdminId,
		instance.port,
	);
	await untilInstanceStarted(instance.process.stdout);
}

beforeAll(async () => {
	clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));
	sourcesDirectory = await mkdtemp(join(tmpdir(), "workbench-sources-"));
	pluginCacheDirectory = await mkdtemp(
		join(tmpdir(), "workbench-plugin-cache-"),
	);
	await runToSuccess(
		[process.execPath, BUILD_CLIENT],
		{
			CLIENT_DIRECTORY: clientDirectory,
			BUILT_IN_SOURCES_DIRECTORY: sourcesDirectory,
		},
		"",
	);
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterEach(async () => {
	for (const source of fakeSources.splice(0)) await source.stop();
	for (const instance of instances.splice(0)) {
		instance.process.kill("SIGKILL");
		await instance.process.exited;
		await instance.database.drop();
	}
});

afterAll(async () => {
	await browser?.close();
	for (const directory of [
		clientDirectory,
		sourcesDirectory,
		pluginCacheDirectory,
		...fixtureDirectories,
	])
		if (directory !== undefined)
			await rm(directory, { recursive: true, force: true });
});

async function openPage(url: string): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({ locale: "en-US" });
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function openPageWithoutPluginFiles(url: string): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({
		locale: "en-US",
		serviceWorkers: "block",
	});
	await context.route(PLUGIN_FILES, (route) => route.abort());
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

type PageFailingPluginList = {
	readonly page: Page;
	readonly letPluginListThrough: () => Promise<void>;
};

async function openPageFailingPluginList(
	url: string,
): Promise<PageFailingPluginList> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({
		locale: "en-US",
		serviceWorkers: "block",
	});
	await context.route(PLUGIN_LIST, (route) =>
		route.fulfill({ status: 500, body: "Internal Server Error" }),
	);
	const page = await context.newPage();
	await page.goto(url);
	return { page, letPluginListThrough: () => context.unroute(PLUGIN_LIST) };
}

async function logInByKeyboard(page: Page, user: ShellUser): Promise<void> {
	await page
		.getByRole("heading", { name: "Log in to the Workbench" })
		.waitFor();
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.name);
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.password);
	await page.keyboard.press("Enter");
}

async function untilShellShown(page: Page): Promise<void> {
	await page.getByRole("navigation", { name: "Navigation" }).waitFor();
}

async function untilPluginsListed(page: Page): Promise<void> {
	await page.getByRole("table", { name: "Installed plugins" }).waitFor();
}

async function addSourceByKeyboard(page: Page, url: URL): Promise<void> {
	await page.getByLabel("URL of a workbench-source.json").focus();
	await page.keyboard.type(url.href);
	await page.keyboard.press("Enter");
}

async function untilAvailablePluginsListed(page: Page): Promise<void> {
	await page
		.getByRole("table", { name: "Available plugins" })
		.getByRole("cell", { name: GALLERY_VERSION, exact: true })
		.waitFor();
}

function sourcesOf(page: Page): Locator {
	return page.getByRole("region", { name: "Sources" });
}

async function listedSources(page: Page): Promise<string[][]> {
	const items = sourcesOf(page).getByRole("listitem");
	return Promise.all(
		(await items.all()).map(async (item) => [
			(await item.getByRole("heading").textContent()) ?? "",
			(await item.locator("dd").textContent()) ?? "",
		]),
	);
}

async function rowsOf(page: Page, table: string): Promise<string[][]> {
	const rows = page.getByRole("table", { name: table }).locator("tbody tr");
	return Promise.all(
		(await rows.all()).map((row) => row.getByRole("cell").allTextContents()),
	);
}

async function followByKeyboard(page: Page, link: string): Promise<void> {
	await page.getByRole("link", { name: link }).focus();
	await page.keyboard.press("Enter");
}

function stateOf(page: Page, plugin: string) {
	const [publisher = "", name = ""] = plugin.split("/");
	return page
		.getByRole("table", { name: "Installed plugins" })
		.getByRole("row")
		.filter({ has: page.getByRole("cell", { name: publisher, exact: true }) })
		.filter({ has: page.getByRole("cell", { name, exact: true }) })
		.getByRole("cell")
		.nth(3);
}

function updatesOf(page: Page, plugin: string) {
	return stateOf(page, plugin).locator("xpath=following-sibling::td[1]");
}

async function focusedName(page: Page): Promise<string> {
	return z
		.string()
		.parse(
			await page.evaluate(
				`document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent.trim()`,
			),
		);
}

async function wcagViolations(page: Page): Promise<unknown> {
	await page.evaluate(axe.source);
	const violations = await page.evaluate(
		`axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
	return violationsSchema.parse(violations);
}

function textNaming(...parts: readonly string[]) {
	return expect.stringMatching(
		new RegExp(`^${parts.map((part) => RegExp.escape(part)).join(".*")}$`),
	);
}

describe("the plugin administration in a browser", () => {
	test(
		"lets the instance admin deactivate a plugin by keyboard, shows the pending restart and restarts the instance, after which an open shell reloads without the plugin",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const shell = await openPage(instance.url);
			await logInByKeyboard(shell, INSTANCE_ADMIN);
			await untilShellShown(shell);
			await shell
				.getByRole("main")
				.getByRole("tab", { name: "Reference", exact: true })
				.waitFor();
			const administration = await openPage(
				`${instance.url}${PLUGIN_ADMINISTRATION}`,
			);
			await logInByKeyboard(administration, INSTANCE_ADMIN);
			await untilPluginsListed(administration);
			const status = administration.getByRole("status");
			await status.getByText("No restart is pending.").waitFor();
			const initialStates = await Promise.all(
				[LAYOUT, REFERENCE].map((plugin) =>
					stateOf(administration, plugin).textContent(),
				),
			);

			await administration
				.getByRole("button", { name: `Deactivate ${REFERENCE}` })
				.focus();
			await administration.keyboard.press("Enter");
			await stateOf(administration, REFERENCE)
				.getByText("Inactive after the restart")
				.waitFor();
			const focusAfterDeactivating = await focusedName(administration);
			await status.getByText("A restart is pending").waitFor();
			const violations = await wcagViolations(administration);
			await administration
				.getByRole("button", { name: "Restart the instance" })
				.focus();
			const shellReloaded = shell.waitForEvent("load", {
				timeout: RESTART_TIMEOUT_MS,
			});
			await administration.keyboard.press("Enter");
			await startAgainOnceEnded(instance);
			await shellReloaded;
			await untilShellShown(shell);
			await status.getByText("No restart is pending.").waitFor({
				timeout: RESTART_TIMEOUT_MS,
			});

			expect({
				initialStates,
				focusAfterDeactivating,
				violations,
				referenceTabs: await shell
					.getByRole("tab", { name: "Reference", exact: true })
					.count(),
				referenceState: await stateOf(administration, REFERENCE).textContent(),
			}).toEqual({
				initialStates: ["Active", "Active"],
				focusAfterDeactivating: `Activate ${REFERENCE}`,
				violations: [],
				referenceTabs: 0,
				referenceState: "Inactive",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps an open shell without reloading after a restart that left the active plugins unchanged",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const shell = await openPage(instance.url);
			await logInByKeyboard(shell, INSTANCE_ADMIN);
			await untilShellShown(shell);
			await shell.evaluate(
				`window.isShellDocumentKept = true; navigation.addEventListener("navigate", () => { window.isShellDocumentKept = false; })`,
			);
			const administration = await openPage(
				`${instance.url}${PLUGIN_ADMINISTRATION}`,
			);
			await logInByKeyboard(administration, INSTANCE_ADMIN);
			await untilPluginsListed(administration);
			const pluginsCheckedAgain = shell.waitForResponse(PLUGIN_LIST, {
				timeout: RESTART_TIMEOUT_MS,
			});

			await administration
				.getByRole("button", { name: "Restart the instance" })
				.click();

			await startAgainOnceEnded(instance);
			await (await pluginsCheckedAgain).finished();
			expect(
				await shell.evaluate(
					`fetch("/api/plugins").then(() => window.isShellDocumentKept === true)`,
				),
			).toBe(true);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"confirms an activation by keyboard and names the optional dependencies of the plugin as a hint, keeping the focus on its button",
		async () => {
			const prepared = await prepareDatabase([LAYOUT, REFERENCE]);
			await installInactiveGalleryUsing(prepared.database, {
				[REFERENCE]: "*",
				"acme/tags": "^2.0.0",
			});
			const instance = await startOn(prepared);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await page.getByRole("button", { name: `Activate ${GALLERY}` }).focus();

			await page.keyboard.press("Enter");

			const status = page.getByRole("status").filter({
				hasText: `${GALLERY} is marked active and will be loaded after the restart.`,
			});
			await status.waitFor();
			await stateOf(page, GALLERY)
				.getByText("Active after the restart")
				.waitFor();
			const notice = status.getByRole("region", {
				name: "Optional dependencies",
			});
			expect({
				items: await notice.getByRole("listitem").allTextContents(),
				hint: await notice
					.getByText(
						"The missing features become available once you install or activate the plugins and restart the instance.",
					)
					.count(),
				focus: await focusedName(page),
				violations: await wcagViolations(page),
			}).toEqual({
				items: [
					textNaming(
						"acme/tags",
						"^2.0.0",
						"optional",
						"not installed – some features are missing",
					),
					textNaming(REFERENCE, "*", "optional", "active"),
				],
				hint: 1,
				focus: `Deactivate ${GALLERY}`,
				violations: [],
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"confirms an activation of a plugin without optional dependencies without a block of optional dependencies",
		async () => {
			const prepared = await prepareDatabase([LAYOUT, REFERENCE]);
			await installInactiveGalleryUsing(prepared.database, {});
			const instance = await startOn(prepared);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);

			await page.getByRole("button", { name: `Activate ${GALLERY}` }).click();

			const status = page.getByRole("status");
			await status
				.getByText(
					`${GALLERY} is marked active and will be loaded after the restart.`,
				)
				.waitFor();
			expect(
				await status
					.getByRole("region", { name: "Optional dependencies" })
					.count(),
			).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows a plugin marked active whose dependency is missing as could not be loaded",
		async () => {
			const prepared = await prepareDatabase([LAYOUT]);
			await markActiveGalleryRequiringMissingMaps(prepared.database);
			const instance = await startOn(prepared);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);

			await logInByKeyboard(page, INSTANCE_ADMIN);

			await untilPluginsListed(page);
			expect(await stateOf(page, GALLERY).textContent()).toBe(
				"Could not be loaded",
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is reachable by keyboard when no active plugin provides a layout",
		async () => {
			const instance = await startInstance([REFERENCE]);
			const page = await openPage(instance.url);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await page.getByText("No active plugin provides a layout.").waitFor();
			const violations = await wcagViolations(page);

			await followByKeyboard(page, "Manage plugins");

			await untilPluginsListed(page);
			expect({
				violations,
				layoutState: await stateOf(page, LAYOUT).textContent(),
			}).toEqual({ violations: [], layoutState: "Inactive" });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is reachable by keyboard when the layout does not load",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const page = await openPageWithoutPluginFiles(instance.url);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await page.getByText("The plugin could not be loaded.").waitFor();
			const violations = await wcagViolations(page);

			await followByKeyboard(page, "Manage plugins");

			await untilPluginsListed(page);
			expect({
				violations,
				layoutState: await stateOf(page, LAYOUT).textContent(),
			}).toEqual({ violations: [], layoutState: "Active" });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is offered on a shell that could not be loaded, which reloads once the instance restarted",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const { page: shell, letPluginListThrough } =
				await openPageFailingPluginList(instance.url);
			await logInByKeyboard(shell, INSTANCE_ADMIN);
			await shell.getByText("The Workbench could not be loaded.").waitFor();
			const violations = await wcagViolations(shell);
			const administrationUrl = await shell
				.getByRole("link", { name: "Manage plugins" })
				.getAttribute("href");
			const administration = await openPage(
				`${instance.url}${PLUGIN_ADMINISTRATION}`,
			);
			await logInByKeyboard(administration, INSTANCE_ADMIN);
			await untilPluginsListed(administration);
			await administration
				.getByRole("button", { name: `Deactivate ${REFERENCE}` })
				.click();
			await stateOf(administration, REFERENCE)
				.getByText("Inactive after the restart")
				.waitFor();
			await letPluginListThrough();
			const shellReloaded = shell.waitForEvent("load", {
				timeout: RESTART_TIMEOUT_MS,
			});

			await administration
				.getByRole("button", { name: "Restart the instance" })
				.click();

			await startAgainOnceEnded(instance);
			await shellReloaded;
			await untilShellShown(shell);
			expect({
				violations,
				administrationUrl,
				referenceTabs: await shell
					.getByRole("tab", { name: "Reference", exact: true })
					.count(),
			}).toEqual({
				violations: [],
				administrationUrl: PLUGIN_ADMINISTRATION,
				referenceTabs: 0,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the instance admin add a source by keyboard and shows its available plugins with publisher, name, version, description, required and optional plugins",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);

			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));

			await untilAvailablePluginsListed(page);
			expect({
				sources: await listedSources(page),
				available: await rowsOf(page, "Available plugins"),
				violations: await wcagViolations(page),
			}).toEqual({
				sources: [["acme", source.urlOf(SOURCE_FILE).href]],
				available: [
					[
						"acme",
						"gallery",
						GALLERY_VERSION,
						"Pictures in a grid",
						"acme/maps ^1.0.0",
						"acme/tags ^2.0.0",
						"Install",
					],
				],
				violations: [],
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the instance admin install a plugin from a source after confirming publisher, version, digest and full access, after which the activated plugin loads after the restart",
		async () => {
			const source = await startNotesSource();
			const digest = await digestServedBy(source, NOTES_ARTIFACT);
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await page
				.getByRole("button", { name: `Install ${NOTES} ${NOTES_VERSION}` })
				.click();
			const dialog = page.getByRole("dialog", { name: `Install ${NOTES}?` });
			await dialog.waitFor();
			const confirmation = {
				details: await dialog.locator("dd").allTextContents(),
				notice: await dialog
					.getAttribute("aria-describedby")
					.then((id) => page.locator(`[id="${id}"]`).textContent()),
				violations: await wcagViolations(page),
			};

			await dialog
				.getByRole("button", { name: "Install with full access" })
				.click();

			await page
				.getByRole("status")
				.getByText(
					`${NOTES} is installed. Activate it to load it after the restart.`,
				)
				.waitFor();
			const stateAfterInstalling = await stateOf(page, NOTES).textContent();
			await page.getByRole("button", { name: `Activate ${NOTES}` }).click();
			await stateOf(page, NOTES)
				.getByText("Active after the restart")
				.waitFor();
			await page.getByRole("button", { name: "Restart the instance" }).click();
			await startAgainOnceEnded(instance);
			await page
				.getByRole("status")
				.getByText("No restart is pending.")
				.waitFor({ timeout: RESTART_TIMEOUT_MS });
			await stateOf(page, NOTES)
				.getByText("Active", { exact: true })
				.waitFor({ timeout: RESTART_TIMEOUT_MS });
			expect({ ...confirmation, stateAfterInstalling }).toEqual({
				details: ["acme", "notes", NOTES_VERSION, digest],
				notice:
					"This plugin sees all data of the instance. It runs inside the instance without isolation; install it only if you trust its publisher.",
				violations: [],
				stateAfterInstalling: "Inactive",
			});
		},
		INSTALL_TEST_TIMEOUT_MS,
	);

	test(
		"loads the view of an installed plugin from its chunk only once it is shown, keeps its state while another tab is shown, renders it with the React of the shell and styles it with the stylesheet of its artifact",
		async () => {
			const source = await startNotesSource();
			const prepared = await prepareDatabase([LAYOUT, REFERENCE]);
			const instance = await startOn(prepared);
			const administration = await openPage(
				`${instance.url}${PLUGIN_ADMINISTRATION}`,
			);
			await logInByKeyboard(administration, INSTANCE_ADMIN);
			await untilPluginsListed(administration);
			await addSourceByKeyboard(administration, source.urlOf(SOURCE_FILE));
			await administration
				.getByRole("button", { name: `Install ${NOTES} ${NOTES_VERSION}` })
				.click();
			await administration
				.getByRole("button", { name: "Install with full access" })
				.click();
			await administration
				.getByRole("button", { name: `Activate ${NOTES}` })
				.click();
			await stateOf(administration, NOTES)
				.getByText("Active after the restart")
				.waitFor();
			await administration
				.getByRole("button", { name: "Restart the instance" })
				.click();
			await startAgainOnceEnded(instance);
			if (browser === undefined) throw new Error("the browser did not start");
			const shell = await (
				await browser.newContext({ locale: "en-US" })
			).newPage();
			const scripts = recordScripts(shell);
			await shell.goto(instance.url);
			await logInByKeyboard(shell, INSTANCE_ADMIN);
			await shell
				.getByRole("main")
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			const chunksBeforeShown = await notesChunksIn(scripts);

			await shell
				.getByRole("main")
				.getByRole("tab", { name: "Notes", exact: true })
				.click();

			const heading = shell
				.getByRole("main")
				.getByRole("heading", { name: NOTES_HEADING });
			await heading.waitFor();
			await shell.getByRole("button", { name: "Counted 0" }).click();
			await shell.getByRole("button", { name: "Counted 1" }).waitFor();
			await shell
				.getByRole("main")
				.getByRole("tab", { name: "Reference", exact: true })
				.click();
			await shell
				.getByRole("main")
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			await shell
				.getByRole("main")
				.getByRole("tab", { name: "Notes", exact: true })
				.click();
			await heading.waitFor();
			const counterOnceShownAgain = await shell
				.getByRole("main")
				.getByRole("button", { name: /^Counted / })
				.textContent();
			const imports = importMapSchema.parse(
				await shell.evaluate(
					`JSON.parse(document.querySelector('script[type="importmap"]').textContent).imports`,
				),
			);
			const fetched = await Promise.all(scripts);
			const reactCopies = fetched
				.filter(({ source }) => source.includes(REACT_ITSELF))
				.map(({ path }) => path);
			expect({
				chunksBeforeShown,
				chunksOnceShown: await notesChunksIn(scripts),
				counterOnceShownAgain,
				reactCopies,
				reactOfImportMap: imports.react,
				fontSize: await shell.evaluate(
					`getComputedStyle([...document.querySelectorAll("main h2")].find((element) => element.textContent === ${JSON.stringify(NOTES_HEADING)})).fontSize`,
				),
			}).toEqual({
				chunksBeforeShown: [],
				chunksOnceShown: [expect.stringMatching(PLUGIN_CHUNK)],
				counterOnceShownAgain: "Counted 1",
				reactCopies: [expect.stringMatching(/^\/assets\/shell-/)],
				reactOfImportMap: expect.stringMatching(/^\/assets\//),
				fontSize: NOTES_FONT_SIZE,
			});
		},
		INSTALL_TEST_TIMEOUT_MS,
	);

	test(
		"tells the instance admin that a source answered with a server error",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			source.answerWithServerError("broken/workbench-source.json");
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);

			await addSourceByKeyboard(
				page,
				source.urlOf("broken/workbench-source.json"),
			);

			await sourcesOf(page)
				.getByRole("alert")
				.getByText("The source answered with a server error.")
				.waitFor();
			expect(await listedSources(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the instance admin change the URL of a source and remove it, after which a plugin installed from it gets no more updates",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			source.serve(MOVED_SOURCE_FILE, GALLERY_OFFER);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await untilAvailablePluginsListed(page);
			await installGalleryFromItsSource(instance.database);
			await page.reload();
			await untilAvailablePluginsListed(page);
			const updatesBeforeRemoving = await updatesOf(
				page,
				GALLERY,
			).textContent();
			await page.getByLabel("New URL of the source acme").fill("");
			await page
				.getByLabel("New URL of the source acme")
				.fill(source.urlOf(MOVED_SOURCE_FILE).href);
			await page
				.getByRole("button", { name: "Change URL of the source acme" })
				.click();
			await sourcesOf(page)
				.getByText(source.urlOf(MOVED_SOURCE_FILE).href, { exact: true })
				.waitFor();

			await page
				.getByRole("button", { name: "Remove the source acme" })
				.click();

			await updatesOf(page, GALLERY).getByText("No more updates").waitFor();
			expect({
				updatesBeforeRemoving,
				sources: await listedSources(page),
				galleryState: await stateOf(page, GALLERY).textContent(),
			}).toEqual({
				updatesBeforeRemoving: "",
				sources: [],
				galleryState: "Inactive",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the instance admin uninstall a plugin together with its data after confirming, after which the restart deletes its data and the plugin is no longer listed",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await untilAvailablePluginsListed(page);
			await installGalleryFromItsSource(instance.database);
			await instance.database.sql`
				INSERT INTO core.instance_setting_values (setting, value, set_at)
				VALUES ('acme/gallery.columns', '3'::jsonb, ${GALLERY_INSTALLED_AT})`;
			await page.reload();
			await untilPluginsListed(page);
			await page.getByRole("button", { name: `Uninstall ${GALLERY}` }).click();
			const dialog = page.getByRole("dialog", {
				name: `Uninstall ${GALLERY}?`,
			});
			await dialog.waitFor();
			await dialog.getByLabel("Delete its data").check();
			const violations = await wcagViolations(page);

			await dialog.getByRole("button", { name: "Uninstall" }).click();
			await page
				.getByRole("status")
				.getByText(
					`${GALLERY} is uninstalled; the next start deletes its data.`,
				)
				.waitFor();
			await page.getByRole("button", { name: "Restart the instance" }).click();
			await startAgainOnceEnded(instance);

			expect({
				violations,
				isGalleryListed: (await rowsOf(page, "Installed plugins")).some(
					([publisher, name]) => `${publisher}/${name}` === GALLERY,
				),
				settings: await instance.database.sql`
					SELECT setting FROM core.instance_setting_values
					WHERE starts_with(setting, 'acme/gallery.')`,
			}).toEqual({ violations: [], isGalleryListed: false, settings: [] });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps saying that a plugin could not be changed when an earlier check for updates is answered afterwards",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			const heldCheck = Promise.withResolvers<Route>();
			await page.route(UPDATES_CHECK, (route) => heldCheck.resolve(route));
			await page.route(PLUGIN_DEACTIVATION, (route) => route.abort());
			// The sources section has a status of its own after the page's.
			const status = page.getByRole("status").first();
			await page.getByRole("button", { name: "Check for updates" }).click();
			const check = await heldCheck.promise;
			await page
				.getByRole("button", { name: `Deactivate ${REFERENCE}` })
				.click();
			await status
				.getByText(`The plugin ${REFERENCE} could not be changed.`)
				.waitFor();
			const listedAfterTheCheck = page.waitForResponse(INSTALLED_PLUGINS);

			await check.continue();

			await (await listedAfterTheCheck).finished();
			expect(await status.textContent()).toContain(
				`The plugin ${REFERENCE} could not be changed.`,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps a token dialog checking when a check the admin left with Esc succeeds afterwards",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await untilAvailablePluginsListed(page);
			const heldChecks = [
				Promise.withResolvers<Route>(),
				Promise.withResolvers<Route>(),
			];
			let receivedChecks = 0;
			await page.route(SOURCE_TOKEN_CHANGE, (route) => {
				heldChecks[receivedChecks]?.resolve(route);
				receivedChecks += 1;
			});
			const dialog = page.getByRole("dialog", {
				name: "Set a token for the source acme",
			});
			const setToken = page.getByRole("button", {
				name: "Set token (source acme)",
			});
			await setToken.click();
			await dialog.getByLabel("New token").fill("first-token");
			await dialog.getByLabel("New token").press("Enter");
			const leftCheck = await heldChecks[0]?.promise;
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			await setToken.click();
			await dialog.getByLabel("New token").fill("second-token");
			await dialog.getByLabel("New token").press("Enter");
			await heldChecks[1]?.promise;

			await leftCheck?.continue();

			await page
				.getByRole("status")
				.getByText(
					"The token of the source acme is changed; the instance fetches the source with it from now on.",
				)
				.waitFor();
			expect({
				isOpen: await dialog.isVisible(),
				button: await dialog
					.getByRole("button", { name: "Checking the token…" })
					.count(),
			}).toEqual({ isOpen: true, button: 1 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps adding a private source while the admin removes another source",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const privateSource = startPrivateSource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await untilAvailablePluginsListed(page);
			const heldAddition = Promise.withResolvers<Route>();
			await page.route(PRIVATE_SOURCE_ADDITION, (route) =>
				heldAddition.resolve(route),
			);
			await submitPrivateSource(page, privateSource.urlOf(SOURCE_FILE));
			await heldAddition.promise;

			await page
				.getByRole("button", { name: "Remove the source acme" })
				.click();

			await page.getByText("No source has been added yet.").waitFor();
			expect({
				isBusy: await page
					.locator("form")
					.filter({ has: page.getByLabel("Token (optional)") })
					.getAttribute("aria-busy"),
				status: await page
					.getByRole("status")
					.filter({ hasText: "Fetching the source with the token…" })
					.count(),
			}).toEqual({ isBusy: "true", status: 1 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps saying that the sources could not be changed when an earlier private source is added afterwards",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const privateSource = startPrivateSource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);
			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));
			await untilAvailablePluginsListed(page);
			const heldAddition = Promise.withResolvers<Route>();
			await page.route(PRIVATE_SOURCE_ADDITION, (route) =>
				heldAddition.resolve(route),
			);
			await page.route(SOURCE_REMOVAL, (route) => route.abort());
			await submitPrivateSource(page, privateSource.urlOf(SOURCE_FILE));
			const addition = await heldAddition.promise;
			await page
				.getByRole("button", { name: "Remove the source acme" })
				.click();
			const alert = sourcesOf(page).getByRole("alert").first();
			await alert.getByText("The sources could not be changed.").waitFor();

			await addition.continue();

			await sourcesOf(page)
				.getByRole("heading", { name: "globex", exact: true })
				.waitFor();
			expect(await alert.textContent()).toContain(
				"The sources could not be changed.",
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is neither offered nor shown to a user who is not the instance admin",
		async () => {
			const instance = await startInstance([LAYOUT, REFERENCE]);
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);

			await logInByKeyboard(page, USER);

			await untilShellShown(page);
			expect({
				links: await page.getByRole("link", { name: "Manage plugins" }).count(),
				tables: await page
					.getByRole("table", { name: "Installed plugins" })
					.count(),
			}).toEqual({ links: 0, tables: 0 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
