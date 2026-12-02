import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axe from "axe-core";
import type { Subprocess } from "bun";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
} from "playwright";
import { z } from "zod";
import { buildClient } from "./client-build.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";

const BUILD_CLIENT = new URL("./build-client.ts", import.meta.url).pathname;
const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;
const MAIN = new URL("./main.ts", import.meta.url).pathname;

const USER = { name: "alice", password: "correct horse battery staple" };

const OFFLINE_HINT =
	"You are offline. The Workbench works again once the connection is back.";

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const SETUP_TIMEOUT_MS = 120_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const RELEASE_TEST_TIMEOUT_MS = 90_000;

const CACHED_PATHS = `(async () => {
	const paths = [];
	for (const name of await caches.keys()) {
		const cache = await caches.open(name);
		for (const request of await cache.keys()) paths.push(new URL(request.url).pathname);
	}
	return paths.sort();
})()`;

const UNTIL_CONTROLLED = `navigator.serviceWorker.controller !== null || new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(true)))`;

/** Checks for a new service worker, as a browser does on navigation, and waits until it is active. */
const UPDATE_SERVICE_WORKER = `(async () => {
	const registration = await navigator.serviceWorker.ready;
	await registration.update();
	const worker = registration.installing ?? registration.waiting;
	if (worker === null || worker.state === "activated") return;
	await new Promise((resolve) => worker.addEventListener("statechange", () => {
		if (worker.state === "activated") resolve();
	}));
})()`;

const logEntrySchema = z.looseObject({ message: z.string() });

const installabilitySchema = z.object({
	installabilityErrors: z.array(z.object({ errorId: z.string() })),
});

const violationsSchema = z.array(
	z.object({ id: z.string(), nodes: z.array(z.unknown()) }),
);

type Instance = Subprocess<"ignore", "pipe", "pipe">;

let database: FreshDatabase | undefined;
const temporaryDirectories: string[] = [];
const instances: Instance[] = [];
let browser: Browser | undefined;
let releaseDirectory = "";
let shellUrl = "";

async function runToSuccess(
	command: readonly string[],
	env: Record<string, string>,
	stdin: string,
): Promise<void> {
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
}

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

async function startInstance(
	clientDirectory: string,
	port: number,
): Promise<{ readonly instance: Instance; readonly url: string }> {
	if (database === undefined) throw new Error("the database is missing");
	const instance = Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			DATABASE_URL: database.url,
			PORT: String(port),
			PLUGINS: "default-layout,reference",
			CLIENT_DIRECTORY: clientDirectory,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	instances.push(instance);
	const started = await untilInstanceStarted(instance.stdout);
	return { instance, url: `http://localhost:${started}/` };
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

async function stopInstance(instance: Instance): Promise<void> {
	instance.kill("SIGKILL");
	await instance.exited;
}

/** The paths a release consists of: the page of the shell, its manifest and every asset. */
async function releasePaths(clientDirectory: string): Promise<string[]> {
	const assets = await readdir(join(clientDirectory, "assets"));
	return [
		"/",
		"/popout",
		"/manifest.webmanifest",
		...assets.map((asset) => `/assets/${asset}`),
	].sort();
}

async function openContext(): Promise<BrowserContext> {
	if (browser === undefined) throw new Error("the browser did not start");
	return browser.newContext({ locale: "en-US" });
}

/** Opens the shell and waits until its service worker controls the page. */
async function openControlledShell(
	context: BrowserContext,
	url: string,
): Promise<Page> {
	const page = await context.newPage();
	await page.goto(url);
	await page.evaluate(UNTIL_CONTROLLED);
	return page;
}

async function logIn(page: Page): Promise<void> {
	await page.getByLabel("Name").fill(USER.name);
	await page.getByLabel("Password").fill(USER.password);
	await page.getByRole("button", { name: "Log in" }).click();
	await page.getByRole("navigation", { name: "Navigation" }).waitFor();
}

async function popOut(page: Page, view: string): Promise<void> {
	await page
		.getByRole("button", { name: `Layout actions for ${view}`, exact: true })
		.click();
	await page
		.getByRole("dialog", { name: `Layout actions for ${view}`, exact: true })
		.getByRole("button", { name: "Pop out", exact: true })
		.click();
}

async function cachedPaths(page: Page): Promise<string[]> {
	return z.array(z.string()).parse(await page.evaluate(CACHED_PATHS));
}

async function wcagViolations(page: Page): Promise<unknown> {
	await page.evaluate(axe.source);
	const violations = await page.evaluate(
		`axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
	return violationsSchema.parse(violations);
}

beforeAll(async () => {
	database = await createFreshDatabase();
	releaseDirectory = await temporaryDirectory("workbench-client-");
	await runToSuccess(
		[process.execPath, BUILD_CLIENT],
		{ CLIENT_DIRECTORY: releaseDirectory },
		"",
	);
	await runToSuccess(
		[process.execPath, CREATE_USER, "--name", USER.name],
		{ DATABASE_URL: database.url },
		`${USER.password}\n`,
	);
	shellUrl = (await startInstance(releaseDirectory, 0)).url;
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
	for (const instance of instances) await stopInstance(instance);
	await database?.drop();
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

describe("the shell as a progressive web app", () => {
	test(
		"meets the installability criteria of Chromium",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			const devtools = await context.newCDPSession(page);

			const installability = installabilitySchema.parse(
				await devtools.send("Page.getInstallabilityErrors"),
			);

			expect(installability.installabilityErrors).toEqual([]);
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows the cached shell with an offline hint instead of an error page when reloaded without network",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			await logIn(page);
			await context.setOffline(true);

			await page.reload();

			await expect(
				page.getByRole("status").filter({ hasText: "offline" }).textContent(),
			).resolves.toBe(OFFLINE_HINT);
			expect(await page.title()).toBe("Workbench");
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"loads the shell again once the connection is back",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			await logIn(page);
			await context.setOffline(true);
			await page.reload();
			await page.getByText(OFFLINE_HINT).waitFor();

			await context.setOffline(false);

			await page.getByRole("navigation", { name: "Navigation" }).waitFor();
			expect(await page.getByText(OFFLINE_HINT).count()).toBe(0);
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps the loaded shell and says that it is offline when the connection drops, without violations of WCAG 2.2 AA",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			await logIn(page);

			await context.setOffline(true);

			await page.getByText(OFFLINE_HINT).waitFor();
			expect(
				await page.getByRole("navigation", { name: "Navigation" }).count(),
			).toBe(1);
			expect(await wcagViolations(page)).toEqual([]);
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"pops a view out into its own window without network",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			await logIn(page);
			await context.setOffline(true);
			await page.getByText(OFFLINE_HINT).waitFor();

			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				popOut(page, "Reference"),
			]);

			await popout
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			expect(
				await popout.getByRole("heading", { name: "Reference" }).count(),
			).toBe(1);
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"caches only the files of the release, no answers of the API",
		async () => {
			const context = await openContext();
			const page = await openControlledShell(context, shellUrl);
			await logIn(page);

			const paths = await cachedPaths(page);

			expect(paths).toEqual(await releasePaths(releaseDirectory));
			await context.close();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"replaces the cached shell with the files of a new release",
		async () => {
			const nextRelease = await temporaryDirectory("workbench-client-");
			const noPlugins = await temporaryDirectory("workbench-packages-");
			await buildClient({
				packagesDirectory: noPlugins,
				outputDirectory: nextRelease,
			});
			const first = await startInstance(releaseDirectory, 0);
			const context = await openContext();
			const page = await openControlledShell(context, first.url);
			await stopInstance(first.instance);
			await startInstance(nextRelease, Number(new URL(first.url).port));
			const expected = await releasePaths(nextRelease);

			await page.evaluate(UPDATE_SERVICE_WORKER);

			expect(await cachedPaths(page)).toEqual(expected);
			await context.close();
		},
		RELEASE_TEST_TIMEOUT_MS,
	);
});
