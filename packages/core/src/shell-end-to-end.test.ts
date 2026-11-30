import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axe from "axe-core";
import type { Subprocess } from "bun";
import { type Browser, chromium, type Page } from "playwright";
import { z } from "zod";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";

const BUILD_CLIENT = new URL("./build-client.ts", import.meta.url).pathname;
const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;
const MAIN = new URL("./main.ts", import.meta.url).pathname;

const USER = { name: "alice", password: "correct horse battery staple" };

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const TABBABLE_CONTROLS = `document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])').length`;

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
	await page.getByRole("navigation", { name: "Views" }).waitFor();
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
		"shows the regions of the default layout and the view of the reference plugin after a login by keyboard",
		async () => {
			const page = await openShell("en-US");

			await logInByKeyboard(page);

			const regions = {
				topbar: await page.getByRole("banner").count(),
				navigation: await page
					.getByRole("navigation", { name: "Views" })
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
					.getByRole("heading", { name: "Reference" })
					.count(),
			).toBe(1);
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
			await page.keyboard.press("Tab");
			const third = await focused(page);

			expect(await page.evaluate(TABBABLE_CONTROLS)).toBe(3);
			expect([first, second, third]).toEqual([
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
				{
					tag: "button",
					text: "Reference",
					outlineStyle: "solid",
					isInMain: false,
				},
			]);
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
