import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axe from "axe-core";
import type { Subprocess } from "bun";
import { type Browser, chromium, type Page } from "playwright";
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
			artifact: {
				url: "https://example.org/acme/plugins/acme-gallery-1.0.0.tar.gz",
				sha256: "0".repeat(64),
			},
		},
	],
	signature: null,
});

const PLUGIN_ADMINISTRATION = "?page=plugins";

const PLUGIN_FILES = /\/plugins\//;

const PLUGIN_LIST = /\/api\/plugins$/;

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const SETUP_TIMEOUT_MS = 120_000;

const BROWSER_TEST_TIMEOUT_MS = 60_000;

const RESTART_TIMEOUT_MS = 30_000;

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
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version: GALLERY_VERSION,
		essential: false,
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

async function installGalleryFromItsSource(
	database: FreshDatabase,
): Promise<void> {
	const artifact = galleryArtifact();
	await database.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, source_id, active, artifact, installed_at)
		SELECT 'acme', 'gallery', ${GALLERY_VERSION}, ${sha256Of(artifact)}, 'added', id, false, ${artifact}, ${GALLERY_INSTALLED_AT}
		FROM core.plugin_sources WHERE publisher = 'acme'`;
}

function startGallerySource(): FakeSource {
	const source = startFakeSource();
	fakeSources.push(source);
	source.serve(SOURCE_FILE, GALLERY_OFFER);
	return source;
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
		"lets the instance admin add a source by keyboard and shows its available plugins with publisher, name, version, description and requirements",
		async () => {
			const instance = await startInstance([LAYOUT]);
			const source = startGallerySource();
			const page = await openPage(`${instance.url}${PLUGIN_ADMINISTRATION}`);
			await logInByKeyboard(page, INSTANCE_ADMIN);
			await untilPluginsListed(page);

			await addSourceByKeyboard(page, source.urlOf(SOURCE_FILE));

			await untilAvailablePluginsListed(page);
			expect({
				sources: (await rowsOf(page, "Sources")).map((row) => row.slice(0, 2)),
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
					],
				],
				violations: [],
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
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

			await page
				.getByRole("status")
				.getByText("The source answered with a server error.")
				.waitFor();
			expect(await page.getByRole("table", { name: "Sources" }).count()).toBe(
				0,
			);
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
			await page
				.getByRole("table", { name: "Sources" })
				.getByRole("cell", {
					name: source.urlOf(MOVED_SOURCE_FILE).href,
					exact: true,
				})
				.waitFor();

			await page
				.getByRole("button", { name: "Remove the source acme" })
				.click();

			await updatesOf(page, GALLERY).getByText("No more updates").waitFor();
			expect({
				updatesBeforeRemoving,
				sources: await page.getByRole("table", { name: "Sources" }).count(),
				galleryState: await stateOf(page, GALLERY).textContent(),
			}).toEqual({
				updatesBeforeRemoving: "",
				sources: 0,
				galleryState: "Inactive",
			});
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
