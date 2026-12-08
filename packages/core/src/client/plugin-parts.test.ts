import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import axe from "axe-core";
import { type Browser, chromium, type Page, type Route } from "playwright";

const PAGE_ENTRY = new URL("./testing/failing-part-page.tsx", import.meta.url)
	.pathname;

const ORIGIN = "http://workbench.test";

const PAGE_URL = `${ORIGIN}/`;

const PAGE_SCRIPT_URL = `${ORIGIN}/page.js`;

const CHUNK_URL = `${ORIGIN}/assets/failing-1a2b.js`;

const NOTICE = "The plugin could not be loaded.";

const RELOAD_NOTICE =
	"The Workbench was updated. Reload the page to load this plugin.";

const RELOAD = "Reload";

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const OVERVIEW = "Overview of the plugin";

const PLUGIN_CHUNK = `export default {
	messages: { en: {}, de: {} },
	views: { overview: () => ${JSON.stringify(OVERVIEW)} },
	commands: {},
	contributions: {},
	layout: null,
};
`;

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const VIEW_TIMEOUT_MS = 10_000;

let browser: Browser | undefined;
let pageScript = "";

async function bundledPageScript(): Promise<string> {
	const build = await Bun.build({
		entrypoints: [PAGE_ENTRY],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
	});
	const [script] = build.outputs;
	if (script === undefined) throw new Error("the page has no script");
	return script.text();
}

type PageWithFailedView = {
	readonly page: Page;
	readonly chunkRequests: () => number;
	readonly pageLoads: () => number;
};

type ChunkAnswer = (route: Route) => Promise<void>;

async function pageAnsweringChunk(
	answer: ChunkAnswer,
): Promise<PageWithFailedView> {
	if (browser === undefined) throw new Error("the browser did not start");
	const page = await browser.newPage();
	let requests = 0;
	let loads = 0;
	page.on("request", (request) => {
		if (request.url() === CHUNK_URL && request.method() === "GET")
			requests += 1;
	});
	await page.route(PAGE_URL, (route) => {
		loads += 1;
		return route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><html lang="en"><title>Failing part</title><div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script>`,
		});
	});
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	await page.route(CHUNK_URL, answer);
	await page.goto(PAGE_URL);
	return { page, chunkRequests: () => requests, pageLoads: () => loads };
}

async function pageWithFailedView(): Promise<PageWithFailedView> {
	let chunkResponses = 0;
	const opened = await pageAnsweringChunk((route) => {
		if (route.request().method() !== "GET")
			return route.fulfill({ status: 503 });
		chunkResponses += 1;
		return chunkResponses === 1
			? route.fulfill({ status: 503, body: "Service Unavailable" })
			: route.fulfill({ contentType: "text/javascript", body: PLUGIN_CHUNK });
	});
	await opened.page.getByText(NOTICE).waitFor();
	await untilReportedErrors(opened.page, 1);
	return opened;
}

const chunkGoneAfterRelease: ChunkAnswer = (route) =>
	route.fulfill({
		status: 404,
		contentType: "application/problem+json",
		body: JSON.stringify({ code: "route_not_found" }),
	});

async function violationsOf(page: Page): Promise<unknown> {
	await page.evaluate(axe.source);
	return page.evaluate(
		`axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
}

function untilReportedErrors(page: Page, count: number): Promise<unknown> {
	return page.waitForFunction(
		(count) =>
			document.documentElement.dataset.reportedErrors === String(count),
		count,
	);
}

function reportedErrorsOf(page: Page): Promise<string | undefined> {
	return page.evaluate(() => document.documentElement.dataset.reportedErrors);
}

beforeAll(async () => {
	pageScript = await bundledPageScript();
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
});

describe("a view whose chunk fails to load", () => {
	test(
		"keeps its notice when it renders again, without requesting the chunk anew",
		async () => {
			const { page, chunkRequests } = await pageWithFailedView();
			const renderAgain = page.getByRole("button", { name: "Render again" });
			await renderAgain.click();
			await renderAgain.click();
			await page.locator('section[data-renders="2"]').waitFor();

			const reportedErrors = await reportedErrorsOf(page);

			expect({
				chunkRequests: chunkRequests(),
				reportedErrors,
				notices: await page.getByText(NOTICE).count(),
			}).toEqual({ chunkRequests: 1, reportedErrors: "1", notices: 1 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"loads the chunk through the browser again once it is mounted anew",
		async () => {
			const { page, chunkRequests } = await pageWithFailedView();
			await page.getByRole("button", { name: "Mount again" }).click();

			await page.getByText(OVERVIEW).waitFor({ timeout: VIEW_TIMEOUT_MS });

			expect({
				chunkRequests: chunkRequests(),
				reportedErrors: await reportedErrorsOf(page),
				notices: await page.getByText(NOTICE).count(),
			}).toEqual({ chunkRequests: 2, reportedErrors: "1", notices: 0 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("a view whose chunk the instance no longer has after a release", () => {
	test(
		"offers to reload the page instead of the plugin-not-loaded notice",
		async () => {
			const { page } = await pageAnsweringChunk(chunkGoneAfterRelease);
			await page.getByText(RELOAD_NOTICE).waitFor({ timeout: VIEW_TIMEOUT_MS });

			expect({
				reloads: await page.getByRole("button", { name: RELOAD }).count(),
				notices: await page.getByText(NOTICE).count(),
				reportedErrors: await reportedErrorsOf(page),
				violations: await violationsOf(page),
			}).toEqual({
				reloads: 1,
				notices: 0,
				reportedErrors: "0",
				violations: [],
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"reloads the page when its reload is chosen with the keyboard",
		async () => {
			const { page, pageLoads } = await pageAnsweringChunk(
				chunkGoneAfterRelease,
			);
			const reload = page.getByRole("button", { name: RELOAD });
			await reload.waitFor({ timeout: VIEW_TIMEOUT_MS });
			while (
				!(await reload.evaluate((button) => button === document.activeElement))
			)
				await page.keyboard.press("Tab");

			await Promise.all([
				page.waitForEvent("load"),
				page.keyboard.press("Enter"),
			]);

			expect(pageLoads()).toBe(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("a view whose chunk fails for another reason than a release", () => {
	test.each<[string, ChunkAnswer]>([
		["the network fails", (route) => route.abort("internetdisconnected")],
		[
			"the code of the chunk throws",
			(route) =>
				route.fulfill({
					contentType: "text/javascript",
					body: 'throw new Error("the chunk is broken");',
				}),
		],
	])(
		"shows the plugin-not-loaded notice without a reload when %s",
		async (_case, answer) => {
			const { page } = await pageAnsweringChunk(answer);
			await page.getByText(NOTICE).waitFor();
			await untilReportedErrors(page, 1);

			expect({
				reloads: await page.getByRole("button", { name: RELOAD }).count(),
				reloadNotices: await page.getByText(RELOAD_NOTICE).count(),
			}).toEqual({ reloads: 0, reloadNotices: 0 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
