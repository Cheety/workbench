import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
	type Route,
} from "playwright";

const PAGE_ENTRY = new URL("./testing/shell-page.tsx", import.meta.url)
	.pathname;

const ORIGIN = "http://workbench.test";

const PAGE_PATH = "/";

const PAGE_SCRIPT_URL = `${ORIGIN}/page.js`;

const SESSION_PATH = "/api/session";

const PLUGINS_PATH = "/api/plugins";

const LAYOUT_CHUNK_PATH = "/plugins/0123456789abcdef/layout.js";

const LAYOUT_STYLESHEET_PATH = "/plugins/0123456789abcdef/layout.css";

const SESSION = {
	user: { name: "alice" },
	isInstanceAdmin: false,
	csrfToken: "csrf-token",
};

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

const ACTIVE_PLUGINS = {
	plugins: [
		{
			name: "workbench/default-layout",
			client: {
				catalog: {
					messages: { en: {}, de: {} },
					layout: true,
				},
				chunk: LAYOUT_CHUNK_PATH,
				stylesheet: LAYOUT_STYLESHEET_PATH,
			},
		},
	],
};

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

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

async function openShellPage(
	onSession: (route: Route) => Promise<void>,
): Promise<{ readonly context: BrowserContext; readonly page: Page }> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({ locale: "en-US" });
	const page = await context.newPage();
	await page.route(`${ORIGIN}${PAGE_PATH}`, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><html lang="en"><title>Shell</title><div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script>`,
		}),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	await page.route(`${ORIGIN}${SESSION_PATH}`, onSession);
	await page.route(`${ORIGIN}${PLUGINS_PATH}`, (route) =>
		json(route, ACTIVE_PLUGINS),
	);
	await page.route(`${ORIGIN}${LAYOUT_STYLESHEET_PATH}`, (route) =>
		route.fulfill({ status: 200, contentType: "text/css", body: "" }),
	);
	await page.route(`${ORIGIN}${LAYOUT_CHUNK_PATH}`, (route) =>
		route.fulfill({ contentType: "text/javascript", body: LAYOUT_CHUNK }),
	);
	await page.route(`${ORIGIN}/api/operations/core.listOverrides`, (route) =>
		json(route, { overrides: [] }),
	);
	await page.route(`${ORIGIN}/api/operations/core.listWorkspaces`, (route) =>
		json(route, { workspaces: [] }),
	);
	await page.route(
		`${ORIGIN}/api/operations/core.listPersonalSettings`,
		(route) => json(route, { settings: [], nextCursor: null }),
	);
	await page.route(`${ORIGIN}/api/operations/core.listShortcuts`, (route) =>
		json(route, { shortcuts: [] }),
	);
	await page.goto(`${ORIGIN}${PAGE_PATH}`);
	return { context, page };
}

async function reportedErrorsOf(page: Page): Promise<string | undefined> {
	return page.evaluate(() => document.documentElement.dataset.reportedErrors);
}

beforeAll(async () => {
	pageScript = await bundledPageScript(PAGE_ENTRY);
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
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
				await checkSessionWhileOnlineFires((route) => json(route, SESSION));

			try {
				await page
					.getByText(SESSION_SHOWN)
					.or(page.getByText(LOAD_FAILED))
					.waitFor();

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
				await page.getByText(LOAD_FAILED).waitFor();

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
				await page.getByText(LOAD_FAILED).waitFor();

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
					: json(route, SESSION);
			});

			try {
				await page.getByText(LOAD_FAILED).waitFor();

				await page.evaluate(() => {
					window.dispatchEvent(new Event("online"));
				});

				await page.getByText(SESSION_SHOWN).waitFor();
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
