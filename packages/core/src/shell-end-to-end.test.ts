import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Region } from "@workbench/sdk/client";
import axe from "axe-core";
import type { Subprocess } from "bun";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { z } from "zod";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";

const BUILD_CLIENT = new URL("./build-client.ts", import.meta.url).pathname;
const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;
const MAIN = new URL("./main.ts", import.meta.url).pathname;

const USER = { name: "alice", password: "correct horse battery staple" };

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const TABBABLE_CONTROLS = `Array.from(document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')).filter((element) => element.checkVisibility()).length`;

const SETUP_TIMEOUT_MS = 120_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const logEntrySchema = z.looseObject({ message: z.string() });

const violationsSchema = z.array(
	z.object({ id: z.string(), nodes: z.array(z.unknown()) }),
);

const focusSchema = z.object({
	tag: z.string(),
	text: z.string(),
	outlineStyle: z.string(),
	isInMain: z.boolean(),
});

let database: FreshDatabase | undefined;
let clientDirectory: string | undefined;
let instance: Subprocess<"ignore", "pipe", "pipe"> | undefined;
let browser: Browser | undefined;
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

beforeAll(async () => {
	database = await createFreshDatabase();
	clientDirectory = await mkdtemp(join(tmpdir(), "workbench-client-"));
	await runToSuccess(
		[process.execPath, BUILD_CLIENT],
		{ CLIENT_DIRECTORY: clientDirectory },
		"",
	);
	await runToSuccess(
		[process.execPath, CREATE_USER, "--name", USER.name],
		{ DATABASE_URL: database.url },
		`${USER.password}\n`,
	);
	instance = Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			DATABASE_URL: database.url,
			PORT: "0",
			PLUGINS: "default-layout,reference",
			CLIENT_DIRECTORY: clientDirectory,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const port = await untilInstanceStarted(instance.stdout);
	shellUrl = `http://localhost:${port}/`;
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
	instance?.kill("SIGKILL");
	await instance?.exited;
	await database?.drop();
	if (clientDirectory !== undefined)
		await rm(clientDirectory, { recursive: true, force: true });
});

async function openShell(locale: string): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({ locale });
	const page = await context.newPage();
	await page.goto(shellUrl);
	return page;
}

async function wcagViolations(page: Page): Promise<unknown> {
	await page.evaluate(axe.source);
	const violations = await page.evaluate(
		`axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
	return violationsSchema.parse(violations);
}

async function focused(page: Page): Promise<z.infer<typeof focusSchema>> {
	return focusSchema.parse(
		await page.evaluate(`(() => {
			const element = document.activeElement;
			return {
				tag: element.tagName.toLowerCase(),
				text: (element.textContent ?? "").trim(),
				outlineStyle: getComputedStyle(element).outlineStyle,
				isInMain: element.closest("main") !== null,
			};
		})()`),
	);
}

async function logInByKeyboard(page: Page): Promise<void> {
	await page
		.getByRole("heading", { name: "Log in to the Workbench" })
		.waitFor();
	await page.keyboard.press("Tab");
	await page.keyboard.type(USER.name);
	await page.keyboard.press("Tab");
	await page.keyboard.type(USER.password);
	await page.keyboard.press("Enter");
	await page.getByRole("navigation", { name: "Navigation" }).waitFor();
}

const REGION_LOCATORS: Readonly<Record<Region, (page: Page) => Locator>> = {
	topbar: (page) => page.getByRole("banner"),
	navigation: (page) => page.getByRole("navigation", { name: "Navigation" }),
	main: (page) => page.getByRole("main"),
	sidebar: (page) => page.getByRole("complementary", { name: "Sidebar" }),
	statusBar: (page) => page.getByRole("contentinfo"),
};

function regionOf(page: Page, region: Region): Locator {
	return REGION_LOCATORS[region](page);
}

function tabOf(page: Page, region: Region, view: string): Locator {
	return regionOf(page, region).getByRole("tab", { name: view, exact: true });
}

type DropPoint = "center" | "right edge";

const DROP_POINTS: Readonly<
	Record<DropPoint, (box: { width: number; height: number }) => number>
> = {
	center: ({ width }) => width / 2,
	"right edge": ({ width }) => width - 8,
};

async function dragTab(
	tab: Locator,
	target: Locator,
	at: DropPoint,
): Promise<void> {
	const box = await target.boundingBox();
	if (box === null) throw new Error("the drop target is not visible");
	await tab.dragTo(target, {
		targetPosition: { x: DROP_POINTS[at](box), y: box.height / 2 },
	});
}

async function openLayoutActions(page: Page, view: string): Promise<Locator> {
	await page
		.getByRole("button", { name: `Layout actions for ${view}`, exact: true })
		.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", {
		name: `Layout actions for ${view}`,
		exact: true,
	});
	await dialog.waitFor();
	return dialog;
}

async function chooseLayoutAction(
	page: Page,
	view: string,
	action: string,
): Promise<void> {
	const dialog = await openLayoutActions(page, view);
	await dialog.getByRole("button", { name: action, exact: true }).focus();
	await page.keyboard.press("Enter");
}

async function focusEachTabbableControl(
	page: Page,
): Promise<z.infer<typeof focusSchema>[]> {
	const count = z.number().parse(await page.evaluate(TABBABLE_CONTROLS));
	const reached: z.infer<typeof focusSchema>[] = [];
	for (let index = 0; index < count; index++) {
		await page.keyboard.press("Tab");
		reached.push(await focused(page));
	}
	return reached;
}

describe("the shell in a browser", () => {
	test(
		"offers a login form without violations of WCAG 2.2 AA",
		async () => {
			const page = await openShell("en-US");
			await page
				.getByRole("heading", { name: "Log in to the Workbench" })
				.waitFor();

			expect(await page.title()).toBe("Workbench");
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"refuses a wrong password and says so",
		async () => {
			const page = await openShell("en-US");

			await page.getByLabel("Name").fill(USER.name);
			await page.getByLabel("Password").fill("not the password at all");
			await page.getByRole("button", { name: "Log in" }).click();

			await expect(
				page.getByRole("alert").filter({ hasText: "wrong" }).textContent(),
			).resolves.toBe("The name or the password is wrong.");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"refuses a name of blanks as invalid input, not as a wrong password",
		async () => {
			const page = await openShell("en-US");

			await page.getByLabel("Name").fill("   ");
			await page.getByLabel("Password").fill(USER.password);
			await page.getByRole("button", { name: "Log in" }).click();

			await expect(
				page.getByRole("alert").filter({ hasText: "empty" }).textContent(),
			).resolves.toBe(
				"Enter a name and a password, neither of them empty or too long.",
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows the regions of the default layout and the views of the reference plugin after a login by keyboard",
		async () => {
			const page = await openShell("en-US");

			await logInByKeyboard(page);

			const regions = {
				topbar: await page.getByRole("banner").count(),
				navigation: await page
					.getByRole("navigation", { name: "Navigation" })
					.count(),
				main: await page.getByRole("main").count(),
				sidebar: await page
					.getByRole("complementary", { name: "Sidebar" })
					.count(),
				statusBar: await page.getByRole("contentinfo").count(),
			};
			expect(regions).toEqual({
				topbar: 1,
				navigation: 1,
				main: 1,
				sidebar: 1,
				statusBar: 1,
			});
			expect(
				await page
					.getByRole("main")
					.getByRole("heading", { name: "Reference", exact: true })
					.count(),
			).toBe(1);
			expect(await tabOf(page, "sidebar", "Reference summary").count()).toBe(1);
			expect(await page.getByRole("contentinfo").textContent()).toContain(
				USER.name,
			);
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"reaches every control by keyboard in reading order, each with a visible focus",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await page.evaluate("document.activeElement.blur()");

			await page.keyboard.press("Tab");
			const first = await focused(page);
			await page.keyboard.press("Tab");
			const second = await focused(page);

			expect([first, second]).toEqual([
				{
					tag: "a",
					text: "Skip to the main area",
					outlineStyle: "solid",
					isInMain: false,
				},
				{
					tag: "button",
					text: "Log out",
					outlineStyle: "solid",
					isInMain: false,
				},
			]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows a visible focus on every control it reaches by keyboard",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await page.evaluate("document.activeElement.blur()");

			const reached = await focusEachTabbableControl(page);

			expect(reached.length).toBeGreaterThan(2);
			expect(
				reached.filter(({ outlineStyle }) => outlineStyle !== "solid"),
			).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"moves the focus into the main area through the skip link",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await page.evaluate("document.activeElement.blur()");

			await page.keyboard.press("Tab");
			await page.keyboard.press("Enter");

			expect(await focused(page)).toMatchObject({
				tag: "main",
				isInMain: true,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"logs out by keyboard and offers the login form again",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await page.getByRole("button", { name: "Log out" }).focus();
			await page.keyboard.press("Enter");

			await page
				.getByRole("heading", { name: "Log in to the Workbench" })
				.waitFor();
			expect(await page.getByRole("navigation").count()).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"speaks German to a browser that prefers German",
		async () => {
			const page = await openShell("de-DE");

			await page
				.getByRole("heading", { name: "Bei der Workbench anmelden" })
				.waitFor();

			expect(await page.getAttribute("html", "lang")).toBe("de");
			expect(await page.title()).toBe("Workbench");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the docking layout in a browser", () => {
	test(
		"drags a view by its tab into another allowed region",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await dragTab(
				tabOf(page, "main", "Reference"),
				regionOf(page, "navigation").getByText("No view here"),
				"center",
			);

			await tabOf(page, "navigation", "Reference").waitFor();
			expect(await tabOf(page, "main", "Reference").count()).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"splits a region by dragging a view to the edge of another",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await dragTab(
				tabOf(page, "sidebar", "Reference summary"),
				regionOf(page, "main").getByRole("region", { name: "Reference" }),
				"right edge",
			);

			await tabOf(page, "main", "Reference summary").waitFor();
			const main = regionOf(page, "main");
			expect(
				await Promise.all([
					main
						.getByRole("heading", { name: "Reference", exact: true })
						.isVisible(),
					main
						.getByRole("heading", { name: "Reference summary", exact: true })
						.isVisible(),
				]),
			).toEqual([true, true]);
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each<DropPoint>(["center", "right edge"])(
		"refuses a drop at the %s of a region the view is not allowed in",
		async (at) => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await dragTab(
				tabOf(page, "sidebar", "Reference summary"),
				regionOf(page, "statusBar").getByText("No view here"),
				at,
			);

			await regionOf(page, "sidebar").getByText("Summary, compact").waitFor();
			expect(
				await Promise.all([
					regionOf(page, "statusBar").getByText("No view here").isVisible(),
					tabOf(page, "statusBar", "Reference summary").count(),
				]),
			).toEqual([true, 0]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"offers by keyboard to move a view only into the regions it is allowed in",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			const dialog = await openLayoutActions(page, "Reference summary");

			expect(
				await dialog
					.getByRole("button", { name: /^Move to / })
					.allTextContents(),
			).toEqual(["Move to Navigation", "Move to Main area"]);
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"moves a view by keyboard and shows it compact in a small region",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await chooseLayoutAction(page, "Reference", "Move to Sidebar");

			const sidebar = regionOf(page, "sidebar");
			await sidebar.getByText("Reference plugin, compact").waitFor();
			expect(
				await Promise.all([
					sidebar
						.getByRole("heading", { name: "Reference", exact: true })
						.count(),
					sidebar.getByText("This view of the reference plugin").count(),
					tabOf(page, "main", "Reference").count(),
				]),
			).toEqual([0, 0, 0]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"splits a region by keyboard",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await chooseLayoutAction(page, "Reference summary", "Move to Main area");

			await chooseLayoutAction(page, "Reference summary", "Split right");

			const main = regionOf(page, "main");
			await main.getByRole("region", { name: "Reference summary" }).waitFor();
			expect(
				await Promise.all([
					main.getByRole("region", { name: "Reference", exact: true }).count(),
					main
						.getByRole("heading", { name: "Reference", exact: true })
						.isVisible(),
				]),
			).toEqual([1, true]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"floats a view by keyboard without violations of WCAG 2.2 AA",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await chooseLayoutAction(page, "Reference", "Float");

			await page
				.getByRole("dialog", { name: "Reference", exact: true })
				.waitFor();
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"docks a floating view again by keyboard",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await chooseLayoutAction(page, "Reference", "Float");
			const floating = page.getByRole("dialog", {
				name: "Reference",
				exact: true,
			});
			await floating.waitFor();

			await chooseLayoutAction(page, "Reference", "Dock");

			await floating.waitFor({ state: "detached" });
			expect(await tabOf(page, "main", "Reference").count()).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"pops a view out into its own window in the language of the shell without violations of WCAG 2.2 AA",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				chooseLayoutAction(page, "Reference", "Pop out"),
			]);

			await popout
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			expect(
				await Promise.all([
					tabOf(page, "main", "Reference").count(),
					popout.getAttribute("html", "lang"),
					wcagViolations(popout),
				]),
			).toEqual([0, "en", []]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"tells the user when the browser blocks the window of a popped out view",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await page.evaluate("window.open = () => null");

			await chooseLayoutAction(page, "Reference", "Pop out");

			const alert = page.getByRole("alert").filter({
				hasText:
					"The browser did not open the window. Allow pop-ups for this site and try again.",
			});
			await alert.waitFor();
			expect(
				await Promise.all([
					alert.count(),
					tabOf(page, "main", "Reference").count(),
				]),
			).toEqual([1, 1]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"takes a popped out view back into its region when its window closes",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				chooseLayoutAction(page, "Reference", "Pop out"),
			]);
			await popout
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();

			await popout.close();

			await tabOf(page, "main", "Reference").waitFor();
			expect(await tabOf(page, "main", "Reference").count()).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"accepts a view dragged into a region whose only view is popped out",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				chooseLayoutAction(page, "Reference", "Pop out"),
			]);
			await popout
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();

			await dragTab(
				tabOf(page, "sidebar", "Reference summary"),
				regionOf(page, "main"),
				"center",
			);

			await tabOf(page, "main", "Reference summary").waitFor();
			expect(await tabOf(page, "sidebar", "Reference summary").count()).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"moves a view by keyboard into the grid of a region while the user works in a floating view of it",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);
			await chooseLayoutAction(page, "Reference", "Float");
			const floating = page.getByRole("dialog", {
				name: "Reference",
				exact: true,
			});
			await floating.click();

			await chooseLayoutAction(page, "Reference summary", "Move to Main area");

			await tabOf(page, "main", "Reference summary").waitFor();
			expect(
				await page
					.getByRole("dialog")
					.getByRole("tab", { name: "Reference summary", exact: true })
					.count(),
			).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"closes a view by keyboard and opens it again from the navigation",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await chooseLayoutAction(page, "Reference", "Close view");
			await tabOf(page, "main", "Reference").waitFor({ state: "detached" });
			await regionOf(page, "navigation")
				.getByRole("button", { name: "Open Reference", exact: true })
				.focus();
			await page.keyboard.press("Enter");

			await tabOf(page, "main", "Reference").waitFor();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
