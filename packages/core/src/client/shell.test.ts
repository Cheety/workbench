import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shortcut, workspaceId } from "@workbench/sdk";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
	type Route,
} from "playwright";
import type { z } from "zod";
import { buildClient } from "../client-build.ts";
import { parseJsonText } from "../json-text.ts";
import type { listedOverrides } from "../overrides.ts";
import { roleName } from "../role-name.ts";
import { CSRF_TOKEN_HEADER, type openedSessionSchema } from "../session-api.ts";
import type { listedSettings } from "../setting-operations.ts";
import type { listedShortcuts } from "../shortcuts.ts";
import { wcagViolations } from "../testing/wcag-violations.ts";
import type { workspacePage } from "../workspaces.ts";
import type { PluginClient } from "./client-catalog.ts";

const PAGE_ENTRY = new URL("./testing/shell-page.tsx", import.meta.url)
	.pathname;

const ORIGIN = "http://workbench.test";

const PAGE_PATH = "/";

const PAGE_SCRIPT_URL = `${ORIGIN}/page.js`;

const SHELL_STYLESHEET_URL = `${ORIGIN}/assets/shell.css`;

const SESSION_PATH = "/api/session";

const PLUGINS_PATH = "/api/plugins";

const LAYOUT_CHUNK_PATH = "/plugins/0123456789abcdef/layout.js";

const LAYOUT_STYLESHEET_PATH = "/plugins/0123456789abcdef/layout.css";

const WORKSPACE_ID = workspaceId("01960000-0000-7000-8000-00000000aaaa");

const RECORDS_CHUNK_V1_PATH = "/plugins/fedcba9876543210/records-v1.js";

const RECORDS_CHUNK_V2_PATH = "/plugins/fedcba9876543210/records-v2.js";

const RECORDS_STYLESHEET_PATH = "/plugins/fedcba9876543210/records.css";

const RECORDS_CHUNK_CODE = `export default {
	messages: { en: { untitled: "Untitled" }, de: { untitled: "Ohne Titel" } },
	views: {},
	commands: {
		createRecord: { input: (messages) => ({ title: messages.untitled }) },
		syncSettings: { input: (messages) => ({ title: messages.untitled }) },
	},
	contributions: {},
	layout: null,
};
`;

const SESSION = {
	user: {
		id: "01960000-0000-7000-8000-000000000001",
		name: "alice",
	},
	isInstanceAdmin: false,
	csrfToken: "csrf-token",
	expiresAt: "2026-12-12T00:00:00.000Z",
} satisfies z.infer<typeof openedSessionSchema>;

const ADMIN_SESSION = {
	...SESSION,
	isInstanceAdmin: true,
} satisfies z.infer<typeof openedSessionSchema>;

const SESSION_SHOWN = `Session of ${SESSION.user.name}`;

const LOAD_FAILED =
	"The Workbench could not be loaded. Reload the page to try again.";

const LAYOUT_CHUNK = `export default {
	messages: { en: {}, de: {} },
	views: {},
	commands: {},
	contributions: {},
	layout: ({ user }) => \`Session of \${user.name}\`,
};
`;

const DEFAULT_LAYOUT_CLIENT: PluginClient = {
	catalog: {
		messages: { en: {}, de: {} },
		views: [],
		commands: [],
		contributions: [],
		settings: [],
		layout: true,
	},
	chunk: LAYOUT_CHUNK_PATH,
	stylesheet: LAYOUT_STYLESHEET_PATH,
};

const ACTIVE_PLUGINS = {
	plugins: [
		{
			name: "workbench/default-layout",
			client: DEFAULT_LAYOUT_CLIENT,
		},
	],
};

const NO_OVERRIDES = {
	overrides: [],
} satisfies z.infer<typeof listedOverrides>;

const NO_WORKSPACES = {
	workspaces: [],
	nextCursor: null,
} satisfies z.infer<typeof workspacePage>;

const NO_PERSONAL_SETTINGS = {
	settings: [],
	nextCursor: null,
} satisfies z.infer<typeof listedSettings>;

const DARK_PERSONAL_SETTINGS = {
	settings: [
		{
			setting: "core.theme",
			plugin: "core",
			key: "theme",
			schema: { type: "string", enum: ["light", "dark"], title: "Theme" },
			levels: ["instance", "user"],
			default: "light",
			values: [{ level: "user", value: "dark" }],
			isLocked: false,
			effective: { level: "user", value: "dark" },
		},
	],
	nextCursor: null,
} satisfies z.infer<typeof listedSettings>;

const NO_SHORTCUTS = {
	shortcuts: [],
} satisfies z.infer<typeof listedShortcuts>;

const ONE_WORKSPACE = {
	workspaces: [{ id: WORKSPACE_ID, name: "Verify", role: roleName("editor") }],
	nextCursor: null,
} satisfies z.infer<typeof workspacePage>;

function recordsClient(chunk: string): PluginClient {
	return {
		catalog: {
			messages: {
				en: {
					create: "Add a record",
					sync: "Benutzerkontoeinstellungen synchronisieren",
				},
				de: {
					create: "Eintrag anlegen",
					sync: "Benutzerkontoeinstellungen synchronisieren",
				},
			},
			views: [],
			commands: [
				{
					id: "createRecord",
					title: "create",
					shortcut: shortcut("Alt+Shift+N"),
					kind: "operation",
					operation: "createRecord",
				},
				{
					id: "syncSettings",
					title: "sync",
					kind: "operation",
					operation: "syncSettings",
				},
			],
			contributions: [],
			settings: [],
			layout: false,
		},
		chunk,
		stylesheet: RECORDS_STYLESHEET_PATH,
	};
}

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const SHELL_SETTLE_TIMEOUT_MS = 5_000;

type Pending<Value> = {
	readonly promise: Promise<Value>;
	resolve(value: Value): void;
};

function pending<Value>(): Pending<Value> {
	let resolve: (value: Value) => void = () => {};
	const promise = new Promise<Value>((onResolved) => {
		resolve = onResolved;
	});
	return { promise, resolve };
}

let browser: Browser | undefined;
let pageScript = "";
let shellStylesheet = "";
const temporaryDirectories: string[] = [];

async function bundledPageScript(entry: string): Promise<string> {
	const build = await Bun.build({
		entrypoints: [entry],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
	});
	const [script] = build.outputs;
	if (script === undefined) throw new Error("the page has no script");
	return script.text();
}

function json(route: Route, body: unknown): Promise<void> {
	return route.fulfill({
		status: 200,
		contentType: "application/json",
		body: JSON.stringify(body),
	});
}

function sessionJson(route: Route): Promise<void> {
	return route.fulfill({
		status: 200,
		contentType: "application/json",
		headers: { "cache-control": "no-store" },
		body: JSON.stringify(SESSION),
	});
}

function problem(
	route: Route,
	status: number,
	code: string,
	headers?: Record<string, string>,
): Promise<void> {
	return route.fulfill({
		status,
		contentType: "application/problem+json",
		headers: headers ?? {},
		body: JSON.stringify({ code }),
	});
}

function answerGet(
	route: Route,
	onGet: (route: Route) => Promise<void>,
): Promise<void> {
	return route.request().method() === "GET"
		? onGet(route)
		: problem(route, 405, "method_not_allowed", { allow: "GET" });
}

async function answerOperation(route: Route, body: unknown): Promise<void> {
	if (route.request().method() !== "POST")
		return problem(route, 405, "method_not_allowed", { allow: "POST" });
	if (
		(await route.request().headerValue(CSRF_TOKEN_HEADER)) !== SESSION.csrfToken
	)
		return problem(route, 403, "invalid_csrf_token");
	const raw = route.request().postData();
	if (raw === null || !parseJsonText(raw).parsed)
		return problem(route, 400, "invalid_input");
	return json(route, body);
}

async function openShellPage(
	onSession: (route: Route) => Promise<void>,
): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({ locale: "en-US" });
	const page = await context.newPage();
	await page.route(`${ORIGIN}${PAGE_PATH}`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><html lang="en"><head><title>Shell</title><link rel="stylesheet" href="${SHELL_STYLESHEET_URL}"></head><body><div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script></body></html>`,
		}),
	);
	await page.route(SHELL_STYLESHEET_URL, (route) =>
		route.fulfill({ contentType: "text/css", body: shellStylesheet }),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	await page.route(`${ORIGIN}${SESSION_PATH}`, (route) =>
		answerGet(route, onSession),
	);
	await page.route(`${ORIGIN}${PLUGINS_PATH}`, (route) =>
		answerGet(route, (getRoute) => json(getRoute, ACTIVE_PLUGINS)),
	);
	await page.route(`${ORIGIN}${LAYOUT_STYLESHEET_PATH}`, (route) =>
		route.fulfill({ status: 200, contentType: "text/css", body: "" }),
	);
	await page.route(`${ORIGIN}${LAYOUT_CHUNK_PATH}`, (route) =>
		route.fulfill({ contentType: "text/javascript", body: LAYOUT_CHUNK }),
	);
	await page.route(`${ORIGIN}/api/operations/core.listOverrides`, (route) =>
		answerOperation(route, NO_OVERRIDES),
	);
	await page.route(`${ORIGIN}/api/operations/core.listWorkspaces`, (route) =>
		answerOperation(route, NO_WORKSPACES),
	);
	await page.route(
		`${ORIGIN}/api/operations/core.listPersonalSettings`,
		(route) => answerOperation(route, NO_PERSONAL_SETTINGS),
	);
	await page.route(`${ORIGIN}/api/operations/core.listShortcuts`, (route) =>
		answerOperation(route, NO_SHORTCUTS),
	);
	await page.goto(`${ORIGIN}${PAGE_PATH}`);
	return { context, page };
}

async function reportedErrorsOf(page: Page): Promise<string | undefined> {
	return page.evaluate(() => document.documentElement.dataset.reportedErrors);
}

beforeAll(async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "workbench-shell-test-"));
	temporaryDirectories.push(tempDir);
	const [script, build] = await Promise.all([
		bundledPageScript(PAGE_ENTRY),
		buildClient({ outputDirectory: tempDir }),
	]);
	if (!build.built)
		throw new Error(`the client did not build: ${build.problems.join("; ")}`);
	const stylesheetPath = build.release.files.find((file) =>
		file.endsWith(".css"),
	);
	if (stylesheetPath === undefined)
		throw new Error("the client build has no stylesheet");
	shellStylesheet = await Bun.file(join(tempDir, stylesheetPath)).text();
	pageScript = script;
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

async function checkSessionWhileOnlineFires(
	onRetry: (route: Route) => Promise<void>,
): Promise<{
	readonly context: BrowserContext;
	readonly page: Page;
	readonly sessionChecks: () => number;
}> {
	let checks = 0;
	let isFirstSettled = false;
	const firstCheck = pending<Route>();
	const heldRetries: Route[] = [];
	const { context, page } = await openShellPage((route) => {
		checks += 1;
		if (checks === 1) {
			firstCheck.resolve(route);
			return Promise.resolve();
		}
		if (!isFirstSettled) {
			heldRetries.push(route);
			return Promise.resolve();
		}
		return onRetry(route);
	});
	try {
		const first = await firstCheck.promise;
		await page.evaluate(() => {
			window.dispatchEvent(new Event("online"));
		});
		await Promise.all([
			page.waitForEvent(
				"requestfailed",
				(request) => request === first.request(),
			),
			first.abort("internetdisconnected"),
		]);
		await page.evaluate(() => Promise.resolve());
		isFirstSettled = true;
		for (const route of heldRetries) await onRetry(route);
		return { context, page, sessionChecks: () => checks };
	} catch (error: unknown) {
		await context.close();
		throw error;
	}
}

describe("checking the session of the shell", () => {
	test(
		"checks the session again and shows it when the browser comes online before the failing check settles",
		async () => {
			const { context, page, sessionChecks } =
				await checkSessionWhileOnlineFires(sessionJson);

			try {
				await page
					.getByText(SESSION_SHOWN)
					.or(page.getByText(LOAD_FAILED))
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					sessionShown: await page.getByText(SESSION_SHOWN).count(),
					loadFailed: await page.getByText(LOAD_FAILED).count(),
					sessionChecks: sessionChecks(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					sessionShown: 1,
					loadFailed: 0,
					sessionChecks: 2,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows that the Workbench could not be loaded without checking again when the check fails without an online event",
		async () => {
			let sessionChecks = 0;
			const { context, page } = await openShellPage((route) => {
				sessionChecks += 1;
				return route.abort("internetdisconnected");
			});

			try {
				await page
					.getByText(LOAD_FAILED)
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					loadFailed: await page.getByText(LOAD_FAILED).count(),
					sessionChecks,
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					loadFailed: 1,
					sessionChecks: 1,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"stops after the retry when the session check after coming online fails as well",
		async () => {
			const { context, page, sessionChecks } =
				await checkSessionWhileOnlineFires((route) =>
					route.abort("internetdisconnected"),
				);

			try {
				await page
					.getByText(LOAD_FAILED)
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					loadFailed: await page.getByText(LOAD_FAILED).count(),
					sessionChecks: sessionChecks(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					loadFailed: 1,
					sessionChecks: 2,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"checks the session again and shows it when the browser comes online after the check already failed",
		async () => {
			let sessionChecks = 0;
			const { context, page } = await openShellPage((route) => {
				sessionChecks += 1;
				return sessionChecks === 1
					? route.abort("internetdisconnected")
					: sessionJson(route);
			});

			try {
				await page
					.getByText(LOAD_FAILED)
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				await page.evaluate(() => {
					window.dispatchEvent(new Event("online"));
				});

				await page
					.getByText(SESSION_SHOWN)
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });
				expect({
					sessionShown: await page.getByText(SESSION_SHOWN).count(),
					loadFailed: await page.getByText(LOAD_FAILED).count(),
					sessionChecks,
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					sessionShown: 1,
					loadFailed: 0,
					sessionChecks: 2,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

type CommandShellOptions = {
	readonly session: z.infer<typeof openedSessionSchema>;
	readonly personalSettings?: z.infer<typeof listedSettings>;
	readonly onChunkV1: (route: Route) => Promise<void>;
	readonly onOperation: (route: Route) => Promise<void>;
};

async function openCommandShellPage({
	session,
	personalSettings,
	onChunkV1,
	onOperation,
}: CommandShellOptions): Promise<{
	readonly context: BrowserContext;
	readonly page: Page;
	readonly releaseNewChunk: () => void;
}> {
	if (browser === undefined) throw new Error("the browser did not start");
	let currentChunk = RECORDS_CHUNK_V1_PATH;
	const context = await browser.newContext({ locale: "en-US" });
	const page = await context.newPage();
	await page.route(
		(url) => url.origin === ORIGIN && url.pathname === PAGE_PATH,
		(route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shell</title><link rel="stylesheet" href="${SHELL_STYLESHEET_URL}"></head><body><div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script></body></html>`,
			}),
	);
	await page.route(SHELL_STYLESHEET_URL, (route) =>
		route.fulfill({ contentType: "text/css", body: shellStylesheet }),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	await page.route(`${ORIGIN}${SESSION_PATH}`, (route) =>
		answerGet(route, (getRoute) =>
			getRoute.fulfill({
				status: 200,
				contentType: "application/json",
				headers: { "cache-control": "no-store" },
				body: JSON.stringify(session),
			}),
		),
	);
	await page.route(`${ORIGIN}${PLUGINS_PATH}`, (route) =>
		answerGet(route, (getRoute) =>
			json(getRoute, {
				plugins: [
					{
						name: "workbench/default-layout",
						client: DEFAULT_LAYOUT_CLIENT,
					},
					{
						name: "acme/records",
						client: recordsClient(currentChunk),
					},
				],
			}),
		),
	);
	await page.route(`${ORIGIN}${LAYOUT_STYLESHEET_PATH}`, (route) =>
		route.fulfill({ status: 200, contentType: "text/css", body: "" }),
	);
	await page.route(`${ORIGIN}${RECORDS_STYLESHEET_PATH}`, (route) =>
		route.fulfill({ status: 200, contentType: "text/css", body: "" }),
	);
	await page.route(`${ORIGIN}${LAYOUT_CHUNK_PATH}`, (route) =>
		route.fulfill({ contentType: "text/javascript", body: LAYOUT_CHUNK }),
	);
	await page.route(`${ORIGIN}${RECORDS_CHUNK_V1_PATH}`, onChunkV1);
	await page.route(`${ORIGIN}${RECORDS_CHUNK_V2_PATH}`, (route) =>
		route.fulfill({
			contentType: "text/javascript",
			body: RECORDS_CHUNK_CODE,
		}),
	);
	await page.route(`${ORIGIN}/api/operations/core.listOverrides`, (route) =>
		answerOperation(route, NO_OVERRIDES),
	);
	await page.route(`${ORIGIN}/api/operations/core.listWorkspaces`, (route) =>
		answerOperation(route, ONE_WORKSPACE),
	);
	await page.route(
		`${ORIGIN}/api/operations/core.listPersonalSettings`,
		(route) => answerOperation(route, personalSettings ?? NO_PERSONAL_SETTINGS),
	);
	await page.route(`${ORIGIN}/api/operations/core.listShortcuts`, (route) =>
		answerOperation(route, NO_SHORTCUTS),
	);
	await page.route(
		`${ORIGIN}/api/workspaces/${WORKSPACE_ID}/operations/core.findLayout`,
		(route) => answerOperation(route, { layout: null }),
	);
	await page.route(
		`${ORIGIN}/api/workspaces/${WORKSPACE_ID}/operations/core.listWorkspaceLayouts`,
		(route) =>
			answerOperation(route, { workspaceLayouts: [], nextCursor: null }),
	);
	await page.route(
		`${ORIGIN}/api/workspaces/${WORKSPACE_ID}/operations`,
		(route) =>
			answerGet(route, (getRoute) =>
				json(getRoute, {
					operations: [
						{ name: "acme/records.createRecord", kind: "mutation" },
						{ name: "acme/records.syncSettings", kind: "mutation" },
					],
				}),
			),
	);
	await page.route(
		`${ORIGIN}/api/workspaces/${WORKSPACE_ID}/operations/acme/records.*`,
		onOperation,
	);
	await page.goto(`${ORIGIN}${PAGE_PATH}`);
	await page.getByText(SESSION_SHOWN).waitFor({
		timeout: SHELL_SETTLE_TIMEOUT_MS,
	});
	return {
		context,
		page,
		releaseNewChunk: () => {
			currentChunk = RECORDS_CHUNK_V2_PATH;
		},
	};
}

async function waitUntilCommandsReady(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Commands", exact: true }).click();
	const palette = page.getByRole("dialog", { name: "Commands", exact: true });
	await palette.getByRole("option", { name: "Add a record" }).waitFor();
	await page.keyboard.press("Escape");
	await palette.waitFor({ state: "hidden" });

	await page
		.getByRole("button", { name: "Keyboard shortcuts", exact: true })
		.click();
	const shortcuts = page.getByRole("dialog", {
		name: "Keyboard shortcuts",
		exact: true,
	});
	await shortcuts.and(page.locator('[aria-busy="false"]')).waitFor();
	await page.keyboard.press("Escape");
	await shortcuts.waitFor({ state: "hidden" });
}

async function runCommandFromPalette(page: Page, title: string): Promise<void> {
	await page.getByRole("button", { name: "Commands", exact: true }).click();
	const palette = page.getByRole("dialog", { name: "Commands", exact: true });
	await palette.getByRole("option", { name: title }).waitFor();
	await page.keyboard.type(title);
	await page.keyboard.press("Enter");
}

const MISSING_CHUNK_TEXT =
	"Add a record: The Workbench was updated. Reload the page to load this plugin.";

describe("running a command in the shell", () => {
	test(
		"offers to reload when a command's chunk is missing after a release, reloads via the same path, and succeeds afterwards",
		async () => {
			const { context, page, releaseNewChunk } = await openCommandShellPage({
				session: SESSION,
				onChunkV1: (route) => problem(route, 404, "route_not_found"),
				onOperation: (route) => answerOperation(route, { ok: true }),
			});

			try {
				await waitUntilCommandsReady(page);
				await runCommandFromPalette(page, "Add a record");

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				await commandBar
					.getByRole("status")
					.filter({ hasText: MISSING_CHUNK_TEXT })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });
				const reloadButton = commandBar.getByRole("button", {
					name: "Reload",
					exact: true,
				});
				const reloadCountBefore = await reloadButton.count();
				const failedCount = await commandBar
					.getByText("Add a record failed.")
					.count();
				const errorsBefore = await reportedErrorsOf(page);
				const violations = await wcagViolations(page);

				releaseNewChunk();
				await reloadButton.focus();
				await Promise.all([
					page.waitForEvent("load"),
					page.keyboard.press("Enter"),
				]);
				await page.getByText(SESSION_SHOWN).waitFor({
					timeout: SHELL_SETTLE_TIMEOUT_MS,
				});
				await waitUntilCommandsReady(page);
				await runCommandFromPalette(page, "Add a record");
				await commandBar
					.getByRole("status")
					.filter({ hasText: "Add a record: done." })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					reloadCountBefore,
					failedCount,
					errorsBefore,
					violations,
					reloadCountAfter: await commandBar
						.getByRole("button", { name: "Reload", exact: true })
						.count(),
				}).toEqual({
					reloadCountBefore: 1,
					failedCount: 0,
					errorsBefore: "0",
					violations: [],
					reloadCountAfter: 0,
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"offers to reload when triggered by keyboard shortcut and the command's chunk is missing",
		async () => {
			const { context, page } = await openCommandShellPage({
				session: SESSION,
				onChunkV1: (route) => problem(route, 404, "route_not_found"),
				onOperation: (route) => answerOperation(route, { ok: true }),
			});

			try {
				await waitUntilCommandsReady(page);
				await page.keyboard.press("Alt+Shift+N");

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				await commandBar
					.getByRole("status")
					.filter({ hasText: MISSING_CHUNK_TEXT })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					reloads: await commandBar
						.getByRole("button", { name: "Reload", exact: true })
						.count(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({ reloads: 1, reportedErrors: "0" });
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps the typed query and runs the matching command when a stale close event fires on the open palette",
		async () => {
			const { context, page } = await openCommandShellPage({
				session: SESSION,
				onChunkV1: (route) => problem(route, 404, "route_not_found"),
				onOperation: (route) => answerOperation(route, { ok: true }),
			});

			try {
				await waitUntilCommandsReady(page);
				await page
					.getByRole("button", { name: "Commands", exact: true })
					.click();
				const palette = page.getByRole("dialog", {
					name: "Commands",
					exact: true,
				});
				await palette
					.getByRole("option", {
						name: "Benutzerkontoeinstellungen synchronisieren",
					})
					.waitFor();
				await page.keyboard.type("synchronisieren");
				await palette
					.getByRole("option", {
						name: "Benutzerkontoeinstellungen synchronisieren",
						selected: true,
					})
					.waitFor();

				await palette.evaluate((el) => el.dispatchEvent(new Event("close")));
				await page.keyboard.press("Enter");
				await palette.waitFor({ state: "hidden" });

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				const status = commandBar.getByRole("status");
				await status
					.filter({ hasText: "The Workbench was updated." })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					status: await status.textContent(),
					reloads: await commandBar
						.getByRole("button", { name: "Reload", exact: true })
						.count(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					status:
						"Benutzerkontoeinstellungen synchronisieren: The Workbench was updated. Reload the page to load this plugin.",
					reloads: 1,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"resets the typed query when reopened in the same task after running a command before the queued close event runs",
		async () => {
			const { context, page } = await openCommandShellPage({
				session: SESSION,
				onChunkV1: (route) => problem(route, 404, "route_not_found"),
				onOperation: (route) => answerOperation(route, { ok: true }),
			});

			try {
				await waitUntilCommandsReady(page);
				await page
					.getByRole("button", { name: "Commands", exact: true })
					.click();
				const palette = page.getByRole("dialog", {
					name: "Commands",
					exact: true,
				});
				await palette
					.getByRole("option", {
						name: "Benutzerkontoeinstellungen synchronisieren",
					})
					.waitFor();
				await page.keyboard.type("synchronisieren");
				await palette
					.getByRole("option", {
						name: "Benutzerkontoeinstellungen synchronisieren",
						selected: true,
					})
					.waitFor();

				await page.evaluate(() => {
					const combobox = document.querySelector(
						'[role="combobox"][aria-label="Search commands"]',
					);
					const button = [...document.querySelectorAll("button")].find(
						(candidate) => candidate.textContent?.trim() === "Commands",
					);
					if (
						!(combobox instanceof HTMLInputElement) ||
						!(button instanceof HTMLButtonElement)
					)
						throw new Error("expected command palette controls");
					combobox.dispatchEvent(
						new KeyboardEvent("keydown", {
							key: "Enter",
							bubbles: true,
							cancelable: true,
						}),
					);
					button.click();
				});

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				const status = commandBar.getByRole("status");
				await status
					.filter({
						hasText:
							"Benutzerkontoeinstellungen synchronisieren: The Workbench was updated. Reload the page to load this plugin.",
					})
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				const search = palette.getByRole("combobox", {
					name: "Search commands",
				});
				expect(await search.inputValue()).toBe("");

				await page.keyboard.type("Add a record");
				await palette
					.getByRole("option", { name: "Add a record", selected: true })
					.waitFor();
				await palette.evaluate((el) => el.dispatchEvent(new Event("close")));
				await page.keyboard.press("Enter");
				await palette.waitFor({ state: "hidden" });

				await status
					.filter({ hasText: MISSING_CHUNK_TEXT })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					status: await status.textContent(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({
					status: MISSING_CHUNK_TEXT,
					reportedErrors: "0",
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each<
		readonly [
			string,
			(route: Route) => Promise<void>,
			(route: Route) => Promise<void>,
			string,
		]
	>([
		[
			"the chunk status check returns 503",
			(route) => problem(route, 503, "instance_not_ready"),
			(route) => answerOperation(route, { ok: true }),
			"1",
		],
		[
			"the network disconnects",
			(route) => route.abort("internetdisconnected"),
			(route) => answerOperation(route, { ok: true }),
			"1",
		],
		[
			"the operation answers 500",
			(route) =>
				route.fulfill({
					contentType: "text/javascript",
					body: RECORDS_CHUNK_CODE,
				}),
			(route) => problem(route, 500, "internal_error"),
			"0",
		],
	])(
		"shows the usual failure message without a reload offer when %s",
		async (_reason, onChunkV1, onOperation, expectedErrors) => {
			const { context, page } = await openCommandShellPage({
				session: SESSION,
				onChunkV1,
				onOperation,
			});

			try {
				await waitUntilCommandsReady(page);
				await runCommandFromPalette(page, "Add a record");

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				await commandBar
					.getByRole("status")
					.filter({ hasText: "Add a record failed." })
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				expect({
					reloads: await commandBar
						.getByRole("button", { name: "Reload", exact: true })
						.count(),
					reportedErrors: await reportedErrorsOf(page),
				}).toEqual({ reloads: 0, reportedErrors: expectedErrors });
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lays out the command palette and command bar cleanly across 320, 390, 768 and 1440 px viewports without WCAG 2.2 AA violations",
		async () => {
			const { context, page } = await openCommandShellPage({
				session: ADMIN_SESSION,
				onChunkV1: (route) => problem(route, 404, "route_not_found"),
				onOperation: (route) => answerOperation(route, { ok: true }),
			});

			try {
				await waitUntilCommandsReady(page);
				await runCommandFromPalette(
					page,
					"Benutzerkontoeinstellungen synchronisieren",
				);

				const commandBar = page.getByRole("region", {
					name: "Commands and settings of the shell",
				});
				await commandBar
					.getByRole("status")
					.filter({
						hasText:
							"Benutzerkontoeinstellungen synchronisieren: The Workbench was updated. Reload the page to load this plugin.",
					})
					.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });

				const checks: unknown[] = [];
				for (const [width, height] of [
					[320, 844],
					[390, 844],
					[768, 1024],
					[1440, 900],
				] as const) {
					await page.setViewportSize({ width, height });
					const paletteButton = page.getByRole("button", {
						name: "Commands",
						exact: true,
					});
					await paletteButton.click();
					const palette = page.getByRole("dialog", {
						name: "Commands",
						exact: true,
					});
					await palette.getByRole("option", { name: "Add a record" }).waitFor();
					const paletteViolations = await wcagViolations(page);
					const paletteFits = await palette.evaluate(
						(el) => el.getBoundingClientRect().right <= window.innerWidth,
					);
					await page.keyboard.press("Escape");
					await palette.waitFor({ state: "hidden" });

					const barMetrics = await commandBar.evaluate((el) => {
						const controls = [...el.querySelectorAll("button, a[href]")].filter(
							(control) => control.closest("dialog") === null,
						);
						return {
							overflowsWidth: el.scrollWidth > el.clientWidth,
							exceedsViewport:
								el.getBoundingClientRect().right > window.innerWidth,
							controlNames: controls.map(
								(control) => control.textContent?.trim() ?? "",
							),
							smallControls: controls
								.map((control) => ({
									text: control.textContent?.trim() ?? "",
									height: control.getBoundingClientRect().height,
								}))
								.filter(({ height }) => height < 24),
						};
					});
					const barViolations = await wcagViolations(page);
					checks.push({
						width,
						paletteFits,
						paletteViolations,
						barMetrics,
						barViolations,
					});
				}

				const lightBackground = await page.evaluate(
					() => getComputedStyle(document.body).backgroundColor,
				);
				const { context: darkContext, page: darkPage } =
					await openCommandShellPage({
						session: ADMIN_SESSION,
						personalSettings: DARK_PERSONAL_SETTINGS,
						onChunkV1: (route) => problem(route, 404, "route_not_found"),
						onOperation: (route) => answerOperation(route, { ok: true }),
					});
				let darkBarViolations: Awaited<ReturnType<typeof wcagViolations>>;
				let darkPaletteViolations: Awaited<ReturnType<typeof wcagViolations>>;
				try {
					await darkPage.setViewportSize({ width: 390, height: 844 });
					await darkPage.waitForFunction(
						(light) =>
							getComputedStyle(document.body).backgroundColor !== light,
						lightBackground,
						{ timeout: SHELL_SETTLE_TIMEOUT_MS },
					);
					await waitUntilCommandsReady(darkPage);
					await runCommandFromPalette(
						darkPage,
						"Benutzerkontoeinstellungen synchronisieren",
					);
					await darkPage
						.getByRole("region", {
							name: "Commands and settings of the shell",
						})
						.getByRole("status")
						.filter({
							hasText:
								"Benutzerkontoeinstellungen synchronisieren: The Workbench was updated. Reload the page to load this plugin.",
						})
						.waitFor({ timeout: SHELL_SETTLE_TIMEOUT_MS });
					darkBarViolations = await wcagViolations(darkPage);
					await darkPage
						.getByRole("button", { name: "Commands", exact: true })
						.click();
					const darkPalette = darkPage.getByRole("dialog", {
						name: "Commands",
						exact: true,
					});
					await darkPalette
						.getByRole("option", { name: "Add a record" })
						.waitFor();
					darkPaletteViolations = await wcagViolations(darkPage);
					await darkPage.keyboard.press("Escape");
					await darkPalette.waitFor({ state: "hidden" });
				} finally {
					await darkContext.close();
				}

				expect({ checks, darkBarViolations, darkPaletteViolations }).toEqual({
					checks: [
						{
							width: 320,
							paletteFits: true,
							paletteViolations: [],
							barMetrics: {
								overflowsWidth: false,
								exceedsViewport: false,
								controlNames: [
									"Settings",
									"Commands",
									"Keyboard shortcuts",
									"Links",
									"Reload",
									"Dev panel",
									"Manage plugins",
								],
								smallControls: [],
							},
							barViolations: [],
						},
						{
							width: 390,
							paletteFits: true,
							paletteViolations: [],
							barMetrics: {
								overflowsWidth: false,
								exceedsViewport: false,
								controlNames: [
									"Settings",
									"Commands",
									"Keyboard shortcuts",
									"Links",
									"Reload",
									"Dev panel",
									"Manage plugins",
								],
								smallControls: [],
							},
							barViolations: [],
						},
						{
							width: 768,
							paletteFits: true,
							paletteViolations: [],
							barMetrics: {
								overflowsWidth: false,
								exceedsViewport: false,
								controlNames: [
									"Settings",
									"Commands",
									"Keyboard shortcuts",
									"Links",
									"Reload",
									"Dev panel",
									"Manage plugins",
								],
								smallControls: [],
							},
							barViolations: [],
						},
						{
							width: 1440,
							paletteFits: true,
							paletteViolations: [],
							barMetrics: {
								overflowsWidth: false,
								exceedsViewport: false,
								controlNames: [
									"Settings",
									"Commands",
									"Keyboard shortcuts",
									"Links",
									"Reload",
									"Dev panel",
									"Manage plugins",
								],
								smallControls: [],
							},
							barViolations: [],
						},
					],
					darkBarViolations: [],
					darkPaletteViolations: [],
				});
			} finally {
				await context.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
