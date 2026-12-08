import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "playwright";

const PAGE_ENTRY = new URL("./testing/failing-part-page.tsx", import.meta.url)
	.pathname;

const THROWING_LAYOUT_PAGE_ENTRY = new URL(
	"./testing/throwing-layout-page.tsx",
	import.meta.url,
).pathname;

const ORIGIN = "http://workbench.test";

const PAGE_URL = `${ORIGIN}/`;

const PAGE_SCRIPT_URL = `${ORIGIN}/page.js`;

const CHUNK_URL = `${ORIGIN}/assets/failing-1a2b.js`;

const THROWING_LAYOUT_CHUNK_URL = `${ORIGIN}/assets/throwing-3c4d.js`;

const NOTICE = "The plugin could not be loaded.";

const OVERVIEW = "Overview of the plugin";

const PLUGIN_CHUNK = `export default {
	messages: { en: {}, de: {} },
	views: { overview: () => ${JSON.stringify(OVERVIEW)} },
	commands: {},
	contributions: {},
	layout: null,
};
`;

const THROWING_LAYOUT_CHUNK = `export default {
	messages: { en: {}, de: {} },
	views: {},
	commands: {},
	contributions: {},
	layout: () => {
		throw new Error("the layout failed to render");
	},
};
`;

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const VIEW_TIMEOUT_MS = 10_000;

let browser: Browser | undefined;
let pageScript = "";
let throwingLayoutPageScript = "";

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

type PageWithFailedView = {
	readonly page: Page;
	readonly chunkRequests: () => number;
};

async function pageWithFailedView(): Promise<PageWithFailedView> {
	if (browser === undefined) throw new Error("the browser did not start");
	const page = await browser.newPage();
	let requests = 0;
	page.on("request", (request) => {
		if (request.url() === CHUNK_URL) requests += 1;
	});
	await page.route(PAGE_URL, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script>`,
		}),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	let chunkResponses = 0;
	await page.route(CHUNK_URL, (route) => {
		chunkResponses += 1;
		return chunkResponses === 1
			? route.fulfill({ status: 503, body: "Service Unavailable" })
			: route.fulfill({ contentType: "text/javascript", body: PLUGIN_CHUNK });
	});
	await page.goto(PAGE_URL);
	await page.getByText(NOTICE).waitFor();
	await untilReportedErrors(page, 1);
	return { page, chunkRequests: () => requests };
}

async function pageWithThrowingLayout(): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const page = await browser.newPage();
	await page.route(PAGE_URL, (route) =>
		route.fulfill({
			contentType: "text/html",
			body: `<div id="root"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script>`,
		}),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({
			contentType: "text/javascript",
			body: throwingLayoutPageScript,
		}),
	);
	await page.route(THROWING_LAYOUT_CHUNK_URL, (route) =>
		route.fulfill({
			contentType: "text/javascript",
			body: THROWING_LAYOUT_CHUNK,
		}),
	);
	await page.goto(PAGE_URL);
	return page;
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
	pageScript = await bundledPageScript(PAGE_ENTRY);
	throwingLayoutPageScript = await bundledPageScript(
		THROWING_LAYOUT_PAGE_ENTRY,
	);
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

describe("a layout that throws while it renders", () => {
	test(
		"shows that the plugin could not be loaded and reports the error",
		async () => {
			const page = await pageWithThrowingLayout();

			await untilReportedErrors(page, 1);

			expect({
				reportedErrors: await reportedErrorsOf(page),
				notices: await page.getByText(NOTICE).count(),
			}).toEqual({ reportedErrors: "1", notices: 1 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
