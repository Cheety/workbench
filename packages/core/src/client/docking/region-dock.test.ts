import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium } from "playwright";
import { isCompactSize } from "./region-dock.tsx";

const PAGE_ENTRY = new URL(
	"../testing/strict-docking-page.tsx",
	import.meta.url,
).pathname;

const ORIGIN = "http://workbench.test";

const PAGE_PATH = "/";

const PAGE_SCRIPT_URL = `${ORIGIN}/page.js`;

const ORIENTATION = '"orientation":"HORIZONTAL"';

const UNKNOWN_ORIENTATION = '"orientation":"DIAGONAL"';

const SETUP_TIMEOUT_MS = 60_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

let browser: Browser | undefined;
let pageScript = "";

/** A development build, since only there StrictMode replays the effects. */
async function bundledPageScript(entry: string): Promise<string> {
	const build = await Bun.build({
		entrypoints: [entry],
		target: "browser",
		format: "esm",
		define: { "process.env.NODE_ENV": JSON.stringify("development") },
	});
	const [script] = build.outputs;
	if (script === undefined) throw new Error("the page has no script");
	return script.text();
}

type DockedMain = {
	readonly actionsOf: (view: string) => Promise<readonly string[]>;
	readonly tabsOf: (view: string) => Promise<number>;
	readonly reports: () => Promise<Reports>;
	readonly reportedErrors: () => readonly string[];
};

type Reports = {
	readonly count: string | undefined;
	readonly layout: string | undefined;
};

/** The docked main region; `saved` is the saved layout to restore, if any. */
async function dockedMain(saved: string | null): Promise<DockedMain> {
	if (browser === undefined) throw new Error("the browser did not start");
	const page = await browser.newPage();
	const reportedErrors: string[] = [];
	page.on("pageerror", (error) => reportedErrors.push(error.message));
	await page.route(
		(url) => url.origin === ORIGIN && url.pathname === PAGE_PATH,
		(route) =>
			route.fulfill({
				contentType: "text/html",
				body: `<!doctype html><html lang="en"><title>Docked main</title><div id="root" style="width: 800px; height: 600px"></div><script type="module" src="${PAGE_SCRIPT_URL}"></script>`,
			}),
	);
	await page.route(PAGE_SCRIPT_URL, (route) =>
		route.fulfill({ contentType: "text/javascript", body: pageScript }),
	);
	const search =
		saved === null ? "" : `?${new URLSearchParams({ saved }).toString()}`;
	await page.goto(`${ORIGIN}${PAGE_PATH}${search}`);
	return {
		actionsOf: async (view) => {
			const name = `Layout actions for ${view}`;
			await page.getByRole("button", { name, exact: true }).click();
			const dialog = page.getByRole("dialog", { name });
			await dialog.waitFor();
			return dialog.getByRole("listitem").allInnerTexts();
		},
		tabsOf: (view) =>
			page.locator(".dv-tab").getByText(view, { exact: true }).count(),
		reports: () =>
			page.evaluate(() => ({
				count: document.documentElement.dataset.layoutReports,
				layout: document.documentElement.dataset.reportedLayout,
			})),
		reportedErrors: () => reportedErrors,
	};
}

describe("a region docked under StrictMode", () => {
	beforeAll(async () => {
		pageScript = await bundledPageScript(PAGE_ENTRY);
		browser = await chromium.launch();
	}, SETUP_TIMEOUT_MS);

	afterAll(async () => {
		await browser?.close();
	});

	test(
		"offers the layout actions of its view and opens the view once",
		async () => {
			const main = await dockedMain(null);

			const actions = await main.actionsOf("Overview");

			expect({
				actions,
				tabs: await main.tabsOf("Overview"),
				reports: (await main.reports()).count,
			}).toEqual({
				actions: ["Float", "Pop out", "Close view"],
				tabs: 1,
				reports: "1",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"offers the layout actions of a restored view without reporting the restored layout",
		async () => {
			const { layout } = await (await dockedMain(null)).reports();
			if (layout === undefined) throw new Error("no layout was reported");
			const main = await dockedMain(layout);

			const actions = await main.actionsOf("Overview");

			expect({
				actions,
				tabs: await main.tabsOf("Overview"),
				reports: (await main.reports()).count,
			}).toEqual({
				actions: ["Float", "Pop out", "Close view"],
				tabs: 1,
				reports: "0",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"reports a saved layout that cannot be restored and opens its view anew",
		async () => {
			const { layout } = await (await dockedMain(null)).reports();
			if (layout === undefined) throw new Error("no layout was reported");
			const main = await dockedMain(
				layout.replace(ORIENTATION, UNKNOWN_ORIENTATION),
			);

			const actions = await main.actionsOf("Overview");

			expect({
				actions,
				tabs: await main.tabsOf("Overview"),
				isReported: main.reportedErrors().length > 0,
			}).toEqual({
				actions: ["Float", "Pop out", "Close view"],
				tabs: 1,
				isReported: true,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the compact presentation of a view", () => {
	test.each([
		[{ width: 256, height: 600 }, true],
		[{ width: 800, height: 48 }, true],
		[{ width: 319, height: 600 }, true],
		[{ width: 800, height: 159 }, true],
		[{ width: 320, height: 160 }, false],
		[{ width: 800, height: 600 }, false],
	])("is chosen for a view of %p: %p", (size, isCompact) => {
		expect(isCompactSize(size)).toBe(isCompact);
	});

	test("is not chosen before the view has been laid out", () => {
		expect(isCompactSize({ width: 0, height: 0 })).toBe(false);
	});
});
