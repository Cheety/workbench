import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "playwright";

const PAGE_ENTRY = new URL("./testing/failing-part-page.tsx", import.meta.url)
	.pathname;

const NOTICE = "The plugin could not be loaded.";

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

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

/** The page once its view shows the notice and has reported the failure. */
async function pageWithFailedView(): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const page = await browser.newPage();
	await page.setContent('<div id="root"></div>');
	await page.addScriptTag({ content: pageScript, type: "module" });
	await page.getByText(NOTICE).waitFor();
	await untilCount(page, "reportedErrors", 1);
	return page;
}

function untilCount(
	page: Page,
	name: "chunkRequests" | "reportedErrors",
	count: number,
): Promise<unknown> {
	return page.waitForFunction(
		([name, count]) => document.documentElement.dataset[name] === String(count),
		[name, count] as const,
	);
}

async function countsOf(page: Page) {
	return page.evaluate(() => ({
		chunkRequests: document.documentElement.dataset.chunkRequests,
		reportedErrors: document.documentElement.dataset.reportedErrors,
	}));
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
			const page = await pageWithFailedView();
			const renderAgain = page.getByRole("button", { name: "Render again" });
			await renderAgain.click();
			await renderAgain.click();
			await page.locator('section[data-renders="2"]').waitFor();

			const counts = await countsOf(page);

			expect({
				counts,
				notices: await page.getByText(NOTICE).count(),
			}).toEqual({
				counts: { chunkRequests: "1", reportedErrors: "1" },
				notices: 1,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"requests the chunk again once it is mounted anew",
		async () => {
			const page = await pageWithFailedView();
			await page.getByRole("button", { name: "Mount again" }).click();
			await untilCount(page, "reportedErrors", 2);

			const counts = await countsOf(page);

			expect({
				counts,
				notices: await page.getByText(NOTICE).count(),
			}).toEqual({
				counts: { chunkRequests: "2", reportedErrors: "2" },
				notices: 1,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
