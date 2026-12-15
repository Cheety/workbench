import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Region } from "@workbench/sdk/client";
import { THEMES, type Theme } from "@workbench/ui/themes";
import type { Subprocess } from "bun";
import {
	type Browser,
	chromium,
	type Locator,
	type Page,
	type Route,
} from "playwright";
import { z } from "zod";
import { knowChunkOfAnEarlierRelease } from "./testing/earlier-release.ts";
import { markActivePlugins } from "./testing/installed-plugins.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";
import { wcagViolations } from "./testing/wcag-violations.ts";

const BUILD_CLIENT = new URL("./build-client.ts", import.meta.url).pathname;
const CREATE_USER = new URL("./create-user.ts", import.meta.url).pathname;
const MAIN = new URL("./main.ts", import.meta.url).pathname;

type ShellUser = { readonly name: string; readonly password: string };

const USER: ShellUser = {
	name: "alice",
	password: "correct horse battery staple",
};

const MEMBER: ShellUser = {
	name: "bob",
	password: "battery staple correct horse",
};

const PUBLISHER: ShellUser = {
	name: "carol",
	password: "staple horse correct battery",
};

const CHOOSER: ShellUser = {
	name: "erin",
	password: "horse correct staple battery",
};

const INSTANCE_ADMIN: ShellUser = {
	name: "dave",
	password: "correct staple battery horse",
};

const COMMANDER: ShellUser = {
	name: "frank",
	password: "battery horse staple correct",
};

const CHOOSER_OF_SHORTCUTS: ShellUser = {
	name: "grace",
	password: "staple battery correct horse",
};

const COLLEAGUE: ShellUser = {
	name: "heidi",
	password: "horse battery correct staple",
};

const THEME_CHOOSERS = {
	switching: { name: "ivan", password: "correct battery horse staple" },
	reloading: { name: "judy", password: "battery correct staple horse" },
	reloadingBeforeAnswer: {
		name: "trent",
		password: "horse correct battery staple",
	},
	poppingOut: { name: "mallory", password: "staple correct horse battery" },
	loggingOut: { name: "peggy", password: "battery staple horse correct" },
	reloadingAfterLogout: {
		name: "victor",
		password: "staple correct battery horse",
	},
	losingSession: { name: "walter", password: "correct staple horse battery" },
	leavingWorkspaces: {
		name: "rupert",
		password: "staple horse correct battery",
	},
	choosingWithoutWorkspace: {
		name: "sybil",
		password: "battery correct horse staple",
	},
	clearingWithoutWorkspace: {
		name: "quentin",
		password: "battery horse correct staple",
	},
	checkingWithoutWorkspace: {
		name: "xavier",
		password: "horse battery staple correct",
	},
} as const satisfies Record<string, ShellUser>;

/** Who checks the contrast of each shipped theme; a theme added to `THEMES` needs one here. */
const CONTRAST_CHECKERS: Readonly<Record<Theme, ShellUser>> = {
	light: { name: "niaj", password: "horse staple battery correct" },
	dark: { name: "olivia", password: "correct horse staple battery" },
};

/** How the settings dialog in English names each shipped theme. */
const THEME_CHOICES: Readonly<Record<Theme, string>> = {
	light: "Light",
	dark: "Dark",
};

const TABBABLE_CONTROLS = `Array.from(document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])')).filter((element) => element.checkVisibility()).length`;

/** Widths from the smallest WCAG 1.4.10 reflow width to a desktop. */
const REFLOW_WIDTHS = [320, 390, 440, 560, 639, 768, 1024, 1440];

const SETUP_TIMEOUT_MS = 120_000;

const BROWSER_TEST_TIMEOUT_MS = 30_000;

const logEntrySchema = z.looseObject({ message: z.string() });

const createdUserSchema = z.object({ user: z.string() });

const savedLayoutSchema = z.object({
	regions: z.record(
		z.string(),
		z.looseObject({ panels: z.record(z.string(), z.unknown()) }),
	),
});

const importMapSchema = z.record(z.string(), z.string());

const REACT_ITSELF =
	"React.Children.only expected to receive a single React element child.";

const REFERENCE_VIEW_DESCRIPTION = "This view of the reference plugin";

const focusSchema = z.object({
	tag: z.string(),
	text: z.string(),
	outlineStyle: z.string(),
	isInMain: z.boolean(),
});

let database: FreshDatabase | undefined;
let clientDirectory: string | undefined;
let sourcesDirectory: string | undefined;
let pluginCacheDirectory: string | undefined;
let instance: Subprocess<"ignore", "pipe", "pipe"> | undefined;
let instanceWithoutReference: Subprocess<"ignore", "pipe", "pipe"> | undefined;
let browser: Browser | undefined;
let shellUrl = "";
let memberId = "";
let publisherId = "";
let chooserId = "";
let instanceAdminId = "";
let commanderId = "";
let chooserOfShortcutsId = "";
let colleagueId = "";
const themeChooserIds = new Map<ShellUser, string>();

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

async function createShellUser(user: ShellUser): Promise<string> {
	if (database === undefined) throw new Error("the database is missing");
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

beforeAll(async () => {
	database = await createFreshDatabase();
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
	await runToSuccess(
		[process.execPath, CREATE_USER, "--name", USER.name],
		{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
		`${USER.password}\n`,
	);
	memberId = createdUserSchema.parse(
		JSON.parse(
			await runToSuccess(
				[process.execPath, CREATE_USER, "--name", MEMBER.name],
				{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
				`${MEMBER.password}\n`,
			),
		),
	).user;
	publisherId = createdUserSchema.parse(
		JSON.parse(
			await runToSuccess(
				[process.execPath, CREATE_USER, "--name", PUBLISHER.name],
				{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
				`${PUBLISHER.password}\n`,
			),
		),
	).user;
	chooserId = createdUserSchema.parse(
		JSON.parse(
			await runToSuccess(
				[process.execPath, CREATE_USER, "--name", CHOOSER.name],
				{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
				`${CHOOSER.password}\n`,
			),
		),
	).user;
	instanceAdminId = createdUserSchema.parse(
		JSON.parse(
			await runToSuccess(
				[process.execPath, CREATE_USER, "--name", INSTANCE_ADMIN.name],
				{ DATABASE_URL: database.url, SECRETS_KEY: TEST_SECRETS_KEY },
				`${INSTANCE_ADMIN.password}\n`,
			),
		),
	).user;
	commanderId = await createShellUser(COMMANDER);
	chooserOfShortcutsId = await createShellUser(CHOOSER_OF_SHORTCUTS);
	colleagueId = await createShellUser(COLLEAGUE);
	for (const chooser of [
		...Object.values(THEME_CHOOSERS),
		...Object.values(CONTRAST_CHECKERS),
	])
		themeChooserIds.set(chooser, await createShellUser(chooser));
	instance = await startInstance([
		"workbench/default-layout",
		"workbench/reference",
	]);
	const port = await untilInstanceStarted(instance.stdout);
	shellUrl = `http://localhost:${port}/`;
	browser = await chromium.launch();
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
	await browser?.close();
	for (const started of [instance, instanceWithoutReference]) {
		started?.kill("SIGKILL");
		await started?.exited;
	}
	await database?.drop();
	for (const directory of [
		clientDirectory,
		sourcesDirectory,
		pluginCacheDirectory,
	])
		if (directory !== undefined)
			await rm(directory, { recursive: true, force: true });
});

async function startInstance(
	active: readonly string[],
): Promise<Subprocess<"ignore", "pipe", "pipe">> {
	if (
		database === undefined ||
		clientDirectory === undefined ||
		sourcesDirectory === undefined ||
		pluginCacheDirectory === undefined
	)
		throw new Error(
			"the database, the client or the built-in source is missing",
		);
	await markActivePlugins(database, sourcesDirectory, active);
	return Bun.spawn([process.execPath, MAIN], {
		env: {
			PATH: process.env.PATH ?? "",
			DATABASE_URL: database.url,
			SECRETS_KEY: TEST_SECRETS_KEY,
			PORT: "0",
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

async function openShell(locale: string, url = shellUrl): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({ locale });
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function openShellAt(
	locale: string,
	width: number,
	url: string,
	height = 844,
): Promise<Page> {
	if (browser === undefined) throw new Error("the browser did not start");
	const context = await browser.newContext({
		locale,
		viewport: { width, height },
		isMobile: width < 768,
		hasTouch: width < 1024,
		deviceScaleFactor: width < 1024 ? 2 : 1,
	});
	const page = await context.newPage();
	await page.goto(url);
	return page;
}

async function createWorkspaceOfMember(name: string): Promise<string> {
	if (database === undefined) throw new Error("the database is missing");
	const id = crypto.randomUUID();
	await database.sql`INSERT INTO core.workspaces (id, name, created_at) VALUES (${id}, ${name}, now())`;
	await database.sql`INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at) VALUES (${id}, 'user', ${memberId}, 'viewer', now())`;
	return id;
}

type WorkspaceMember = { readonly user: string; readonly role: string };

// The server tests have no DOM lib, so this names only what a measurement in the browser reads.
type MeasuredElement = {
	readonly textContent: string | null;
	readonly scrollWidth: number;
	readonly clientWidth: number;
	getBoundingClientRect(): { readonly left: number; readonly right: number };
	checkVisibility(): boolean;
	querySelectorAll(selectors: string): Iterable<MeasuredElement>;
};

type MeasuredFit = {
	readonly overflow: number;
	readonly outsideTheDialog: readonly (string | null)[];
	readonly overflowingThemselves: readonly (string | null)[];
};

async function createWorkspace(
	name: string,
	members: readonly WorkspaceMember[],
): Promise<string> {
	if (database === undefined) throw new Error("the database is missing");
	const id = crypto.randomUUID();
	await database.sql`INSERT INTO core.workspaces (id, name, created_at) VALUES (${id}, ${name}, now())`;
	for (const { user, role } of members)
		await database.sql`INSERT INTO core.memberships (workspace_id, actor_kind, actor_id, role, created_at) VALUES (${id}, 'user', ${user}, ${role}, now())`;
	return id;
}

let instanceWithoutReferenceStarted: Promise<string> | undefined;

function instanceWithoutReferenceUrl(): Promise<string> {
	instanceWithoutReferenceStarted ??= (async () => {
		instanceWithoutReference = await startInstance([
			"workbench/default-layout",
		]);
		const port = await untilInstanceStarted(instanceWithoutReference.stdout);
		return `http://localhost:${port}/`;
	})();
	return instanceWithoutReferenceStarted;
}

function inWorkspace(url: string, workspace: string): string {
	return `${url}?workspace=${workspace}`;
}

function untilSaved(
	page: Page,
	region: Region,
	viewId: string,
): Promise<unknown> {
	return page.waitForResponse((response) => {
		if (!response.url().endsWith("/operations/core.saveLayout")) return false;
		const saved = savedLayoutSchema.safeParse(
			response.request().postDataJSON(),
		);
		return (
			response.ok() &&
			saved.success &&
			saved.data.regions[region]?.panels[viewId] !== undefined
		);
	});
}

function recordSavedRegions(page: Page): (readonly string[])[] {
	const saved: (readonly string[])[] = [];
	page.on("request", (request) => {
		if (!request.url().endsWith("/operations/core.saveLayout")) return;
		saved.push(
			Object.keys(
				savedLayoutSchema.parse(request.postDataJSON()).regions,
			).sort(),
		);
	});
	return saved;
}

type FetchedScript = { readonly path: string; readonly source: string };

function recordScripts(page: Page): Promise<FetchedScript>[] {
	const scripts: Promise<FetchedScript>[] = [];
	page.on("response", (response) => {
		if (response.request().resourceType() !== "script") return;
		const path = new URL(response.url()).pathname;
		scripts.push(response.text().then((source) => ({ path, source })));
	});
	return scripts;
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

async function reloadShell(page: Page): Promise<void> {
	await page.reload();
	await page.getByRole("navigation", { name: "Navigation" }).waitFor();
}

async function submitLoginByKeyboard(
	page: Page,
	user: ShellUser,
): Promise<void> {
	await page
		.getByRole("heading", { name: "Log in to the Workbench" })
		.waitFor();
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.name);
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.password);
	await page.keyboard.press("Enter");
}

async function logInInGermanByKeyboard(
	page: Page,
	user: ShellUser,
): Promise<void> {
	await page
		.getByRole("heading", { name: "Bei der Workbench anmelden" })
		.waitFor();
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.name);
	await page.keyboard.press("Tab");
	await page.keyboard.type(user.password);
	await page.keyboard.press("Enter");
	await page.getByRole("navigation", { name: "Navigation" }).waitFor();
}

async function logInByKeyboard(page: Page, user = USER): Promise<void> {
	await submitLoginByKeyboard(page, user);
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
		"takes back the refusal of the last attempt while the next one is pending",
		async () => {
			const page = await openShell("en-US");
			await page.getByLabel("Name").fill(USER.name);
			await page.getByLabel("Password").fill("not the password at all");
			await page.getByRole("button", { name: "Log in" }).click();
			await page.getByRole("alert").filter({ hasText: "wrong" }).waitFor();
			const releaseLogin = await holdRequests(page, "**/api/session", "");

			await page.getByRole("button", { name: "Log in" }).click();
			await page.getByRole("button", { name: "Logging in…" }).waitFor();
			const whilePending = await page.getByRole("alert").textContent();
			await releaseLogin();
			await page.getByRole("alert").filter({ hasText: "wrong" }).waitFor();

			expect(whilePending).toBe("");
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
		"styles a view of the reference plugin with the stylesheet from its artifact",
		async () => {
			const page = await openShell("en-US");
			await logInByKeyboard(page);

			await page
				.getByRole("main")
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();

			const fontSize = await page.evaluate(`(() => {
				const heading = [...document.querySelectorAll("main h2")].find(
					(element) => element.textContent === "Reference",
				);
				return heading === undefined ? null : getComputedStyle(heading).fontSize;
			})()`);

			expect(fontSize).toBe("24px");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"loads a view of the reference plugin from its chunk below /plugins/ and renders it with the React of the shell",
		async () => {
			if (browser === undefined) throw new Error("the browser did not start");
			const page = await (
				await browser.newContext({ locale: "en-US" })
			).newPage();
			const scripts = recordScripts(page);
			await page.goto(shellUrl);
			await logInByKeyboard(page);

			await page
				.getByRole("main")
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();

			const fetched = await Promise.all(scripts);
			const imports = importMapSchema.parse(
				await page.evaluate(
					`JSON.parse(document.querySelector('script[type="importmap"]').textContent).imports`,
				),
			);
			const referenceChunk = fetched.find(({ source }) =>
				source.includes(REFERENCE_VIEW_DESCRIPTION),
			);
			const reactCopies = fetched
				.filter(({ source }) => source.includes(REACT_ITSELF))
				.map(({ path }) => path);
			const reactOfImportMap = fetched.find(
				({ path }) => path === imports.react,
			);
			expect(referenceChunk?.path).toMatch(
				/^\/plugins\/[0-9a-f]{16}\/[^/]+\.js$/,
			);
			expect(reactCopies).toEqual([expect.stringMatching(/^\/assets\/shell-/)]);
			expect(reactOfImportMap?.source).toContain(
				`"./${reactCopies[0]?.slice("/assets/".length)}"`,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"offers to reload in place of a view whose chunk the instance dropped with a new release, and shows the view after the reload",
		async () => {
			const page = await openShell("en-US");
			const knowCurrentRelease = await knowChunkOfAnEarlierRelease(
				page,
				"workbench/reference",
			);
			await logInByKeyboard(page);
			const main = page.getByRole("main");
			const reload = main.getByRole("button", { name: "Reload" }).first();
			await main
				.getByText(
					"The Workbench was updated. Reload the page to load this plugin.",
				)
				.first()
				.waitFor();
			const violations = await wcagViolations(page);
			const notLoaded = await page
				.getByText("The plugin could not be loaded.")
				.count();
			await knowCurrentRelease();
			await reload.focus();

			await page.keyboard.press("Enter");

			await main
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			expect({ violations, notLoaded }).toEqual({
				violations: [],
				notLoaded: 0,
			});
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

	test.each(REFLOW_WIDTHS)(
		"fits a workspace into a viewport %i px wide without horizontal scrolling, with the log-out button and every button inside its region",
		async (width) => {
			if (database === undefined) throw new Error("the database is missing");
			const reader = {
				name: `reflowreader${width}`.padEnd(60, "x"),
				password: "correct horse staple battery reflow",
			};
			const readerId = await createShellUser(reader);
			const workspace = await createWorkspace(`Reflow ${width}`, [
				{ user: readerId, role: "editor" },
			]);
			await createWorkspace(
				`Reflow ${width} with a name as long as a sentence `.repeat(3),
				[{ user: readerId, role: "viewer" }],
			);
			const workspaceLayout = crypto.randomUUID();
			const workspaceLayoutName = `layout${width}`.padEnd(100, "x");
			await database.sql`INSERT INTO core.workspace_layouts (id, workspace_id, name, layout_plugin, regions, published_at) VALUES (${workspaceLayout}, ${workspace}, ${workspaceLayoutName}, 'workbench/default-layout', '{}', now())`;
			const page = await openShellAt(
				"de-DE",
				width,
				`${inWorkspace(shellUrl, workspace)}&layout=${workspaceLayout}`,
			);
			await logInInGermanByKeyboard(page, reader);
			await page
				.getByRole("button", { name: "Als Kopie übernehmen" })
				.waitFor();
			const publishedName = `published${width}`.padEnd(100, "x");
			await page.getByLabel("Name des Workspace-Layouts").fill(publishedName);
			await page
				.getByRole("button", { name: "Layout veröffentlichen" })
				.click();
			await page
				.getByText(`Als Workspace-Layout „${publishedName}“ veröffentlicht.`)
				.waitFor();

			const fit = await page.evaluate(`(() => {
				const viewport = document.documentElement.clientWidth;
				const buttons = [...document.querySelectorAll("button")];
				const logOut = buttons.find((element) => element.textContent === "Abmelden");
				const box = logOut === undefined ? null : logOut.getBoundingClientRect();
				const measured = {
					overflow: document.documentElement.scrollWidth - viewport,
					isLogOutInside: box !== null && box.left >= 0 && box.right <= viewport,
					buttonsOutsideTheirRegion: buttons
						.filter((element) => {
							const region = element.closest("header, nav, main, aside, footer, section");
							if (region === null || !element.checkVisibility()) return false;
							const own = element.getBoundingClientRect();
							const around = region.getBoundingClientRect();
							return own.left < around.left - 1 || own.right > around.right + 1;
						})
						.map((element) => element.textContent),
				};
				const buttonsHiddenFromPointer = buttons
					.filter((element) => element.checkVisibility())
					.filter((element) => {
						element.scrollIntoView({ block: "nearest", inline: "nearest" });
						const own = element.getBoundingClientRect();
						const hit = document.elementFromPoint(own.left + own.width / 2, own.top + own.height / 2);
						return hit === null || !element.contains(hit);
					})
					.map((element) => element.textContent);
				return { ...measured, buttonsHiddenFromPointer, scrolledX: window.scrollX };
			})()`);

			expect(fit).toEqual({
				overflow: 0,
				isLogOutInside: true,
				buttonsOutsideTheirRegion: [],
				buttonsHiddenFromPointer: [],
				scrolledX: 0,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps every region of the stacked workspace usable in a viewport 320 × 568 px",
		async () => {
			const page = await openShellAt("de-DE", 320, shellUrl, 568);
			await logInInGermanByKeyboard(page, USER);

			const tooShort = await page.evaluate(`(() => {
				const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
				const minimumRem = {
					'nav[aria-label="Navigation"]': 10,
					main: 20,
					'aside[aria-label="Rechte Sidebar"]': 10,
				};
				return Object.entries(minimumRem)
					.map(([selector, minimum]) => ({
						selector,
						minimum,
						heightRem: document.querySelector(selector).getBoundingClientRect().height / rem,
					}))
					.filter((region) => region.heightRem < region.minimum);
			})()`);

			expect(tooShort).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each([390, 768, 1440])(
		"logs out by pointer in a viewport %i px wide",
		async (width) => {
			const page = await openShellAt("de-DE", width, shellUrl);
			await logInInGermanByKeyboard(page, USER);

			await page.getByRole("button", { name: "Abmelden" }).click();

			await page
				.getByRole("heading", { name: "Bei der Workbench anmelden" })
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

	test(
		"keeps what a view holds while another tab of its region is shown",
		async () => {
			const workspace = await createWorkspace("Background tab", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await runFromPalette(page, "create");
			const main = regionOf(page, "main");
			await main
				.getByRole("list", { name: "Notes of this workspace" })
				.getByRole("button", { name: "Untitled note" })
				.click();
			await main.getByLabel("Working copy of the note").fill("Kept draft");
			await chooseLayoutAction(page, "Reference summary", "Move to Main area");
			await main
				.getByRole("heading", { name: "Reference summary", exact: true })
				.waitFor();

			await tabOf(page, "main", "Reference").click();

			expect(
				await main.getByLabel("Working copy of the note").inputValue(),
			).toBe("Kept draft");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the layout of a workspace in a browser", () => {
	test(
		"restores the layout of a workspace after a reload, while another workspace keeps its own",
		async () => {
			const accounts = await createWorkspaceOfMember("Accounts");
			const travel = await createWorkspaceOfMember("Travel");
			const page = await openShell("en-US", inWorkspace(shellUrl, accounts));
			await logInByKeyboard(page, MEMBER);
			const saved = untilSaved(page, "sidebar", "workbench/reference.overview");
			await chooseLayoutAction(page, "Reference", "Move to Sidebar");
			await saved;

			await reloadShell(page);
			await tabOf(page, "sidebar", "Reference").waitFor();
			const restored = await tabOf(page, "main", "Reference").count();
			await page
				.getByRole("combobox", { name: "Workspace" })
				.selectOption(travel);
			await tabOf(page, "main", "Reference").waitFor();

			expect([
				restored,
				await tabOf(page, "sidebar", "Reference").count(),
			]).toEqual([0, 0]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"resets the layout to the default layout by its command, also after a reload",
		async () => {
			const workspace = await createWorkspaceOfMember("Reset");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, MEMBER);
			const moved = untilSaved(page, "sidebar", "workbench/reference.overview");
			await chooseLayoutAction(page, "Reference", "Move to Sidebar");
			await moved;

			const reset = untilSaved(page, "main", "workbench/reference.overview");
			await page.getByRole("button", { name: "Reset layout" }).focus();
			await page.keyboard.press("Enter");
			await reset;
			await reloadShell(page);

			await tabOf(page, "main", "Reference").waitFor();
			expect(await tabOf(page, "sidebar", "Reference").count()).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"saves the arrangement of every region once when the workspace has no saved layout",
		async () => {
			const workspace = await createWorkspaceOfMember("First");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const saved = recordSavedRegions(page);
			const first = untilSaved(page, "main", "workbench/reference.overview");
			await logInByKeyboard(page, MEMBER);
			await first;

			const moved = untilSaved(page, "sidebar", "workbench/reference.overview");
			await chooseLayoutAction(page, "Reference", "Move to Sidebar");
			await moved;

			const everyRegion = [
				"main",
				"navigation",
				"sidebar",
				"statusBar",
				"topbar",
			];
			expect(saved).toEqual([everyRegion, everyRegion]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"does not save a restored layout again, only the next change of the user",
		async () => {
			const workspace = await createWorkspaceOfMember("Restored");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, MEMBER);
			const moved = untilSaved(page, "sidebar", "workbench/reference.overview");
			await chooseLayoutAction(page, "Reference", "Move to Sidebar");
			await moved;
			const saved = recordSavedRegions(page);
			await reloadShell(page);
			await tabOf(page, "sidebar", "Reference").waitFor();

			const movedBack = untilSaved(
				page,
				"main",
				"workbench/reference.overview",
			);
			await chooseLayoutAction(page, "Reference", "Move to Main area");
			await movedBack;

			expect(saved).toHaveLength(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows a view of a plugin that is not active as a placeholder without violations of WCAG 2.2 AA",
		async () => {
			const workspace = await createWorkspaceOfMember("Retired");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const saved = untilSaved(page, "main", "workbench/reference.overview");
			await logInByKeyboard(page, MEMBER);
			await saved;

			const other = await openShell(
				"en-US",
				inWorkspace(await instanceWithoutReferenceUrl(), workspace),
			);
			await logInByKeyboard(other, MEMBER);

			await regionOf(other, "main").getByText("Plugin not installed").waitFor();
			expect(
				await Promise.all([
					tabOf(other, "main", "Reference").count(),
					wcagViolations(other),
				]),
			).toEqual([1, []]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"closes the placeholder of a view of a plugin that is not active by keyboard",
		async () => {
			const workspace = await createWorkspaceOfMember("Closed");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const saved = untilSaved(page, "main", "workbench/reference.overview");
			await logInByKeyboard(page, MEMBER);
			await saved;
			const other = await openShell(
				"en-US",
				inWorkspace(await instanceWithoutReferenceUrl(), workspace),
			);
			await logInByKeyboard(other, MEMBER);
			await regionOf(other, "main").getByText("Plugin not installed").waitFor();

			await chooseLayoutAction(other, "Reference", "Close view");

			await tabOf(other, "main", "Reference").waitFor({ state: "detached" });
			expect(
				await regionOf(other, "main").getByText("Plugin not installed").count(),
			).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"names the workspace the user switched to in the address",
		async () => {
			const accounts = await createWorkspaceOfMember("Named accounts");
			const travel = await createWorkspaceOfMember("Named travel");
			const page = await openShell("en-US", inWorkspace(shellUrl, accounts));
			await logInByKeyboard(page, MEMBER);

			await page
				.getByRole("combobox", { name: "Workspace" })
				.selectOption(travel);

			await page.waitForURL(
				(url) => url.searchParams.get("workspace") === travel,
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"says that the Workbench could not be loaded when the instance does not list the workspaces",
		async () => {
			const page = await openShell("en-US");
			await page.route("**/api/operations/core.listWorkspaces", (route) =>
				route.fulfill({ status: 500 }),
			);

			await submitLoginByKeyboard(page, MEMBER);

			await page
				.getByRole("status")
				.getByText("The Workbench could not be loaded.")
				.waitFor();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

function recordErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return errors;
}

function mainToolbarOf(page: Page): Locator {
	return regionOf(page, "main").getByRole("group", {
		name: "Toolbar of Main area",
		exact: true,
	});
}

describe("the region contributions in a browser", () => {
	test(
		"shows the entry a plugin contributes to the toolbar of the main area without violations of WCAG 2.2 AA",
		async () => {
			const page = await openShell("en-US");

			await logInByKeyboard(page);

			await mainToolbarOf(page)
				.getByText("The reference plugin contributes this entry")
				.waitFor();
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"drops the toolbar entry of a plugin that is no longer active without an error",
		async () => {
			const workspace = await createWorkspaceOfMember("Without toolbar");
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const saved = untilSaved(page, "main", "workbench/reference.overview");
			await logInByKeyboard(page, MEMBER);
			await saved;
			await mainToolbarOf(page).waitFor();
			const other = await openShell(
				"en-US",
				inWorkspace(await instanceWithoutReferenceUrl(), workspace),
			);
			await logInByKeyboard(other, MEMBER);
			const errors = recordErrors(other);

			await reloadShell(other);

			await regionOf(other, "main").getByText("Plugin not installed").waitFor();
			expect(await Promise.all([mainToolbarOf(other).count(), errors])).toEqual(
				[0, []],
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

const problemSchema = z.looseObject({ correlationId: z.string() });

type AnsweredProblem = {
	readonly status: number;
	readonly problem: Readonly<Record<string, unknown>>;
};

function untilOpeningAnswered(page: Page): Promise<AnsweredProblem> {
	return page
		.waitForResponse((response) =>
			response.url().endsWith("/operations/core.getWorkspaceLayout"),
		)
		.then(async (response) => {
			const { correlationId: _, ...problem } = problemSchema.parse(
				await response.json(),
			);
			return { status: response.status(), problem };
		});
}

async function publishInShell(page: Page, name: string): Promise<void> {
	await page.getByLabel("Name of the workspace layout").fill(name);
	await page.getByRole("button", { name: "Publish layout" }).click();
}

function workspaceLayoutLink(page: Page, name: string): Locator {
	return page
		.getByRole("navigation", { name: "Workspace layouts" })
		.getByRole("link", { name, exact: true });
}

describe("workspace layouts in a browser", () => {
	test(
		"opens a published workspace layout by its URL for a member, who adopts it as a copy that leaves the original as it is",
		async () => {
			const workspace = await createWorkspace("Published", [
				{ user: publisherId, role: "editor" },
				{ user: memberId, role: "viewer" },
			]);
			const publisher = await openShell(
				"en-US",
				inWorkspace(shellUrl, workspace),
			);
			const first = untilSaved(
				publisher,
				"main",
				"workbench/reference.overview",
			);
			await logInByKeyboard(publisher, PUBLISHER);
			await first;
			const moved = untilSaved(
				publisher,
				"sidebar",
				"workbench/reference.overview",
			);
			await chooseLayoutAction(publisher, "Reference", "Move to Sidebar");
			await moved;
			await publishInShell(publisher, "Review");
			const href = await workspaceLayoutLink(publisher, "Review").getAttribute(
				"href",
			);
			const workspaceLayoutUrl = new URL(href ?? "", shellUrl).href;

			const member = await openShell("en-US", workspaceLayoutUrl);
			await logInByKeyboard(member, MEMBER);
			await tabOf(member, "sidebar", "Reference").waitFor();
			await member
				.getByRole("button", { name: "Adopt as a copy", exact: true })
				.click();
			await member.waitForURL((url) => !url.searchParams.has("layout"));
			const movedBack = untilSaved(
				member,
				"main",
				"workbench/reference.overview",
			);
			await chooseLayoutAction(member, "Reference", "Move to Main area");
			await movedBack;
			const reopened = await openShell("en-US", workspaceLayoutUrl);
			await logInByKeyboard(reopened, PUBLISHER);

			await tabOf(reopened, "sidebar", "Reference").waitFor();
			await reloadShell(member);
			await tabOf(member, "main", "Reference").waitFor();
			expect([
				await tabOf(reopened, "main", "Reference").count(),
				await tabOf(member, "sidebar", "Reference").count(),
			]).toEqual([0, 0]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"answers the URL of a workspace layout for a non-member exactly like the URL of one that does not exist",
		async () => {
			if (database === undefined) throw new Error("the database is missing");
			const workspace = await createWorkspace("Closed circle", [
				{ user: publisherId, role: "owner" },
			]);
			const workspaceLayout = crypto.randomUUID();
			await database.sql`INSERT INTO core.workspace_layouts (id, workspace_id, name, layout_plugin, regions, published_at) VALUES (${workspaceLayout}, ${workspace}, 'Secret', 'workbench/default-layout', '{}', now())`;
			const opened = await Promise.all(
				[workspaceLayout, crypto.randomUUID()].map(async (id) => {
					const page = await openShell(
						"en-US",
						`${inWorkspace(shellUrl, workspace)}&layout=${id}`,
					);
					const answered = untilOpeningAnswered(page);
					await logInByKeyboard(page, MEMBER);
					const bar = page.getByRole("region", {
						name: "Workspace and layout",
					});
					await bar
						.getByText("The workspace layout of the address does not exist.")
						.waitFor();
					return { answered: await answered, bar: await bar.textContent() };
				}),
			);

			expect(opened[0]).toEqual(opened[1]);
			expect(opened[0]?.answered.status).toBe(404);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"says that the role of a viewer does not allow publishing and publishes nothing",
		async () => {
			const workspace = await createWorkspace("Viewed", [
				{ user: memberId, role: "viewer" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const first = untilSaved(page, "main", "workbench/reference.overview");
			await logInByKeyboard(page, MEMBER);
			await first;

			await publishInShell(page, "Mine");

			await page
				.getByText(
					"Your role does not allow you to publish layouts in this workspace.",
				)
				.waitFor();
			expect(
				await page
					.getByRole("navigation", { name: "Workspace layouts" })
					.count(),
			).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

const NOTE_ORDER = "Order of notes";

const SAVE_BUTTONS = {
	"Value of the instance": "Save the value of the instance",
	"Value of the workspace": "Save the value of the workspace",
	"Your value": "Save your value",
} as const;

async function openSettings(page: Page): Promise<Locator> {
	await page.getByRole("button", { name: "Settings", exact: true }).focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
	await dialog.waitFor();
	return dialog;
}

function workspaceSetting(dialog: Locator, setting: string): Locator {
	return dialog
		.getByRole("region", { name: "Settings in this workspace" })
		.getByRole("group", { name: setting, exact: true });
}

function instanceSetting(dialog: Locator, setting: string): Locator {
	return dialog
		.getByRole("region", { name: "Values of the instance and locks" })
		.getByRole("group", { name: setting, exact: true });
}

async function manageInstanceSettings(dialog: Locator): Promise<void> {
	await dialog
		.getByRole("button", {
			name: "Manage the values of the instance and the locks",
		})
		.click();
}

async function saveValue(
	setting: Locator,
	field: keyof typeof SAVE_BUTTONS,
	choice: string,
): Promise<void> {
	await setting
		.getByLabel(field, { exact: true })
		.selectOption({ label: choice });
	await setting
		.getByRole("button", { name: SAVE_BUTTONS[field], exact: true })
		.click();
}

async function untilSettingSays(setting: Locator, text: string): Promise<void> {
	await setting.getByText(text, { exact: true }).waitFor();
}

describe("the settings in a browser", () => {
	test(
		"shows the setting of the reference plugin, labeled by its plugin, with its effective value and without violations of WCAG 2.2 AA",
		async () => {
			const workspace = await createWorkspace("Ordered", [
				{ user: memberId, role: "viewer" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, MEMBER);

			const setting = workspaceSetting(await openSettings(page), NOTE_ORDER);
			await untilSettingSays(
				setting,
				"Effective value: Newest first, the default.",
			);

			expect(
				await setting
					.getByLabel("Your value", { exact: true })
					.locator("option")
					.allTextContents(),
			).toEqual(["Newest first", "Oldest first"]);
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"sets the value of the user, which counts in each of the user's workspaces, and clears it again",
		async () => {
			const first = await createWorkspace("Mine", [
				{ user: chooserId, role: "viewer" },
			]);
			const second = await createWorkspace("Also mine", [
				{ user: chooserId, role: "viewer" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, first));
			await logInByKeyboard(page, CHOOSER);
			const setting = workspaceSetting(await openSettings(page), NOTE_ORDER);
			await saveValue(setting, "Your value", "Oldest first");
			await untilSettingSays(
				setting,
				"Effective value: Oldest first, your value.",
			);

			const other = await openShell("en-US", inWorkspace(shellUrl, second));
			await logInByKeyboard(other, CHOOSER);
			const otherSetting = workspaceSetting(
				await openSettings(other),
				NOTE_ORDER,
			);
			await untilSettingSays(
				otherSetting,
				"Effective value: Oldest first, your value.",
			);
			await otherSetting
				.getByRole("button", { name: "Clear your value", exact: true })
				.click();

			await untilSettingSays(
				otherSetting,
				"Effective value: Newest first, the default.",
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the owner of a workspace set its value for every member",
		async () => {
			const workspace = await createWorkspace("Configured", [
				{ user: publisherId, role: "owner" },
				{ user: memberId, role: "viewer" },
			]);
			const owner = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(owner, PUBLISHER);
			const ownerSetting = workspaceSetting(
				await openSettings(owner),
				NOTE_ORDER,
			);
			await saveValue(ownerSetting, "Value of the workspace", "Oldest first");
			await untilSettingSays(
				ownerSetting,
				"Effective value: Oldest first, the value of the workspace.",
			);

			const member = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(member, MEMBER);

			await untilSettingSays(
				workspaceSetting(await openSettings(member), NOTE_ORDER),
				"Effective value: Oldest first, the value of the workspace.",
			);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"says that a viewer may change neither the value of the workspace nor the values of the instance",
		async () => {
			const workspace = await createWorkspace("Watched", [
				{ user: memberId, role: "viewer" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, MEMBER);
			const dialog = await openSettings(page);
			const setting = workspaceSetting(dialog, NOTE_ORDER);

			await saveValue(setting, "Value of the workspace", "Oldest first");
			await dialog
				.getByText(
					"Your role does not allow you to change the settings of this workspace.",
				)
				.waitFor();
			await manageInstanceSettings(dialog);

			await dialog
				.getByText(
					"Only the instance admin manages the values of the instance and the locks.",
				)
				.waitFor();
			expect(
				await setting
					.getByText("Effective value: Newest first, the default.")
					.count(),
			).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"lets the instance admin lock a setting to the value of the instance, which a member sees locked and cannot change until the lock is lifted",
		async () => {
			const workspace = await createWorkspace("Locked", [
				{ user: instanceAdminId, role: "owner" },
				{ user: memberId, role: "viewer" },
			]);
			const admin = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(admin, INSTANCE_ADMIN);
			const adminDialog = await openSettings(admin);
			await manageInstanceSettings(adminDialog);
			const adminSetting = instanceSetting(adminDialog, NOTE_ORDER);
			await saveValue(adminSetting, "Value of the instance", "Oldest first");
			await adminDialog.getByText("The setting is saved.").waitFor();
			await adminSetting
				.getByRole("button", { name: "Lock", exact: true })
				.click();
			await untilSettingSays(adminSetting, "Locked");

			const member = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(member, MEMBER);
			const memberSetting = workspaceSetting(
				await openSettings(member),
				NOTE_ORDER,
			);
			await untilSettingSays(
				memberSetting,
				"Locked by the instance admin: only the value of the instance counts.",
			);
			const locked = [
				await memberSetting
					.getByText(
						"Effective value: Oldest first, the value of the instance.",
					)
					.count(),
				await memberSetting
					.getByLabel("Your value", { exact: true })
					.isEnabled(),
				await wcagViolations(member),
			];
			await adminSetting
				.getByRole("button", { name: "Lift the lock", exact: true })
				.click();
			await untilSettingSays(adminSetting, "Not locked");
			const clear = adminSetting.getByRole("button", {
				name: "Clear the value of the instance",
				exact: true,
			});
			await clear.click();
			await clear.waitFor({ state: "detached" });

			expect(locked).toEqual([1, false, []]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

const THEME = "Theme";

/** The colours of the shell in the light theme, as the browser computes its tokens. */
const LIGHT_COLOURS = {
	shell: { color: "oklch(0.145 0 0)", background: "oklch(1 0 0)" },
	view: { color: "oklch(0.145 0 0)", background: "oklch(1 0 0)" },
};

/** The colours of the shell in the dark theme, as the browser computes its tokens. */
const DARK_COLOURS = {
	theme: "dark",
	shell: { color: "oklch(0.985 0 0)", background: "oklch(0.145 0 0)" },
	view: { color: "oklch(0.985 0 0)", background: "oklch(0.145 0 0)" },
};

const coloursSchema = z.object({
	color: z.string(),
	background: z.string(),
});

/** The colour of the text of the element and the first background behind it that is not transparent. */
async function coloursOf(page: Page, selector: string): Promise<Colours> {
	return coloursSchema.parse(
		await page.evaluate(`(() => {
			const start = document.querySelector(${JSON.stringify(selector)});
			let current = start;
			let background = "rgba(0, 0, 0, 0)";
			while (current !== null && background === "rgba(0, 0, 0, 0)") {
				background = getComputedStyle(current).backgroundColor;
				current = current.parentElement;
			}
			return { color: getComputedStyle(start).color, background };
		})()`),
	);
}

type Colours = z.infer<typeof coloursSchema>;

type ShownColours = {
	readonly theme: string | null;
	readonly shell: Colours;
	readonly view: Colours;
};

async function shownColours(page: Page): Promise<ShownColours> {
	return {
		theme: await page.getAttribute("html", "data-theme"),
		shell: await coloursOf(page, "body"),
		view: await coloursOf(page, "main h2"),
	};
}

async function openShellOfThemeChooser(chooser: ShellUser): Promise<Page> {
	const id = themeChooserIds.get(chooser);
	if (id === undefined) throw new Error("the theme chooser was not created");
	const workspace = await createWorkspace(`Themed by ${chooser.name}`, [
		{ user: id, role: "viewer" },
	]);
	const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
	await logInByKeyboard(page, chooser);
	return page;
}

async function leaveEveryWorkspace(user: ShellUser): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`DELETE FROM core.memberships WHERE actor_kind = 'user' AND actor_id = ${themeChooserIds.get(user)}`;
}

const PERSONAL_SETTINGS = "**/api/operations/core.listPersonalSettings";

/**
 * Holds each request of the page for the personal settings, which name the
 * theme, until the returned function lets them through.
 */
async function holdPersonalSettings(page: Page): Promise<() => Promise<void>> {
	const held: Route[] = [];
	await page.route(PERSONAL_SETTINGS, (route) => {
		held.push(route);
	});
	return async () => {
		await page.unroute(PERSONAL_SETTINGS);
		for (const route of held) await route.continue();
	};
}

/** The shell of the theme chooser, who is a member of no workspace. */
async function openShellWithoutWorkspace(chooser: ShellUser): Promise<Page> {
	const page = await openShell("en-US");
	await logInByKeyboard(page, chooser);
	return page;
}

function personalSetting(dialog: Locator, setting: string): Locator {
	return dialog
		.getByRole("region", { name: "Your settings in every workspace" })
		.getByRole("group", { name: setting, exact: true });
}

async function choosePersonalTheme(page: Page, theme: string): Promise<void> {
	const dialog = await openSettings(page);
	const setting = personalSetting(dialog, THEME);
	await saveValue(setting, "Your value", theme);
	await untilSettingSays(setting, `Effective value: ${theme}, your value.`);
	await dialog.getByRole("button", { name: "Close", exact: true }).click();
}

async function chooseTheme(page: Page, theme: string): Promise<void> {
	const dialog = await openSettings(page);
	const setting = workspaceSetting(dialog, THEME);
	await saveValue(setting, "Your value", theme);
	await untilSettingSays(setting, `Effective value: ${theme}, your value.`);
	await dialog.getByRole("button", { name: "Close", exact: true }).click();
}

describe("the theme in a browser", () => {
	test(
		"applies to the shell and to the view of a plugin as soon as the user saves it",
		async () => {
			const page = await openShellOfThemeChooser(THEME_CHOOSERS.switching);

			await chooseTheme(page, THEME_CHOICES.dark);

			expect(await shownColours(page)).toEqual(DARK_COLOURS);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is still chosen after a reload",
		async () => {
			const page = await openShellOfThemeChooser(THEME_CHOOSERS.reloading);
			await chooseTheme(page, THEME_CHOICES.dark);

			await reloadShell(page);

			await page
				.locator('html[data-theme="dark"]')
				.waitFor({ state: "attached" });
			expect(await shownColours(page)).toEqual(DARK_COLOURS);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is shown after a reload before the instance names it",
		async () => {
			const page = await openShellOfThemeChooser(
				THEME_CHOOSERS.reloadingBeforeAnswer,
			);
			await chooseTheme(page, THEME_CHOICES.dark);
			const release = await holdPersonalSettings(page);

			await page.reload({ waitUntil: "domcontentloaded" });

			const beforeAnswer = await page.getAttribute("html", "data-theme");
			await release();
			expect(beforeAnswer).toBe("dark");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"applies to a view popped out into its own window",
		async () => {
			const page = await openShellOfThemeChooser(THEME_CHOOSERS.poppingOut);
			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				chooseLayoutAction(page, "Reference", "Pop out"),
			]);
			const heading = popout.getByRole("heading", {
				name: "Reference",
				exact: true,
			});
			await heading.waitFor();

			await chooseTheme(page, THEME_CHOICES.dark);

			await popout
				.locator('html[data-theme="dark"]')
				.waitFor({ state: "attached" });
			expect(await coloursOf(popout, "h2")).toEqual(DARK_COLOURS.view);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is light again on the login form after the user who chose another logs out",
		async () => {
			const page = await openShellOfThemeChooser(THEME_CHOOSERS.loggingOut);
			await chooseTheme(page, THEME_CHOICES.dark);

			await page.getByRole("button", { name: "Log out" }).click();

			await page
				.getByRole("heading", { name: "Log in to the Workbench" })
				.waitFor();
			expect({
				theme: await page.getAttribute("html", "data-theme"),
				shell: await coloursOf(page, "body"),
			}).toEqual({ theme: "light", shell: LIGHT_COLOURS.shell });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is light on the login form after a reload once the user who chose another logged out",
		async () => {
			const page = await openShellOfThemeChooser(
				THEME_CHOOSERS.reloadingAfterLogout,
			);
			await chooseTheme(page, THEME_CHOICES.dark);
			await page.getByRole("button", { name: "Log out" }).click();
			await page
				.getByRole("heading", { name: "Log in to the Workbench" })
				.waitFor();

			await page.reload({ waitUntil: "domcontentloaded" });

			expect(await coloursOf(page, "body")).toEqual(LIGHT_COLOURS.shell);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is light on the login form once the session of the user who chose another ended",
		async () => {
			const page = await openShellOfThemeChooser(THEME_CHOOSERS.losingSession);
			await chooseTheme(page, THEME_CHOICES.dark);
			await page.context().clearCookies();

			await page.reload();

			await page
				.getByRole("heading", { name: "Log in to the Workbench" })
				.waitFor();
			expect(await coloursOf(page, "body")).toEqual(LIGHT_COLOURS.shell);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is the one the user chose while the shell shows no workspace",
		async () => {
			const chooser = THEME_CHOOSERS.leavingWorkspaces;
			const page = await openShellOfThemeChooser(chooser);
			await chooseTheme(page, THEME_CHOICES.dark);
			await leaveEveryWorkspace(chooser);

			await reloadShell(page);

			await page
				.locator('html[data-theme="dark"]')
				.waitFor({ state: "attached" });
			expect(await shownColours(page)).toEqual(DARK_COLOURS);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"applies as soon as the user saves it while the shell shows no workspace",
		async () => {
			const page = await openShellWithoutWorkspace(
				THEME_CHOOSERS.choosingWithoutWorkspace,
			);

			await choosePersonalTheme(page, THEME_CHOICES.dark);

			expect(await shownColours(page)).toEqual(DARK_COLOURS);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is light again once the user clears their value while the shell shows no workspace",
		async () => {
			const page = await openShellWithoutWorkspace(
				THEME_CHOOSERS.clearingWithoutWorkspace,
			);
			await choosePersonalTheme(page, THEME_CHOICES.dark);
			const setting = personalSetting(await openSettings(page), THEME);

			await setting
				.getByRole("button", { name: "Clear your value", exact: true })
				.click();

			await untilSettingSays(setting, "Effective value: Light, the default.");
			expect(await shownColours(page)).toEqual({
				...LIGHT_COLOURS,
				theme: "light",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is offered in the settings without violations of WCAG 2.2 AA while the shell shows no workspace",
		async () => {
			const page = await openShellWithoutWorkspace(
				THEME_CHOOSERS.checkingWithoutWorkspace,
			);

			const setting = personalSetting(await openSettings(page), THEME);

			await untilSettingSays(setting, "Effective value: Light, the default.");
			expect(await wcagViolations(page)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each(THEMES)(
		"%s shows the shell, its settings and a popped out view without violations of WCAG 2.2 AA",
		async (theme) => {
			const page = await openShellOfThemeChooser(CONTRAST_CHECKERS[theme]);
			await chooseTheme(page, THEME_CHOICES[theme]);
			expect(await page.getAttribute("html", "data-theme")).toBe(theme);
			const dialog = await openSettings(page);
			const inSettings = await wcagViolations(page);
			await dialog.getByRole("button", { name: "Close", exact: true }).click();
			const [popout] = await Promise.all([
				page.waitForEvent("popup"),
				chooseLayoutAction(page, "Reference", "Pop out"),
			]);
			await popout
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			expect(await popout.getAttribute("html", "data-theme")).toBe(theme);

			expect({
				inSettings,
				inShell: await wcagViolations(page),
				inPopout: await wcagViolations(popout),
			}).toEqual({ inSettings: [], inShell: [], inPopout: [] });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

async function openPalette(page: Page): Promise<Locator> {
	await page.keyboard.press("Control+K");
	const palette = page.getByRole("dialog", { name: "Commands", exact: true });
	await palette.waitFor();
	return palette;
}

async function untilOperationsKnown(palette: Locator): Promise<void> {
	await palette.locator('[role="listbox"][aria-busy="false"]').waitFor();
}

async function untilCreateNoteOffered(page: Page): Promise<void> {
	const palette = await openPalette(page);
	await palette.getByRole("option", { name: "Create a note" }).waitFor();
	await page.keyboard.press("Escape");
	await palette.waitFor({ state: "hidden" });
}

async function runFromPalette(page: Page, query: string): Promise<void> {
	await openPalette(page);
	await page.keyboard.type(query);
	await page.keyboard.press("Enter");
}

async function runCreateNoteFromPalette(page: Page): Promise<void> {
	const palette = await openPalette(page);
	await palette.getByRole("option", { name: "Create a note" }).waitFor();
	await page.keyboard.type("create");
	await palette
		.getByRole("option", { name: "Create a note", selected: true })
		.waitFor();
	await page.keyboard.press("Enter");
	await palette.waitFor({ state: "hidden" });
}

async function untilCommandSays(page: Page, text: string): Promise<void> {
	await page.getByRole("status").filter({ hasText: text }).waitFor();
}

async function notesIn(workspace: string): Promise<number> {
	if (database === undefined) throw new Error("the database is missing");
	const [row] = await database.sql`
		SELECT count(*)::int AS notes FROM plugin_workbench__reference.notes WHERE workspace_id = ${workspace}`;
	return z.object({ notes: z.number() }).parse(row).notes;
}

const CREATE_NOTE_PATH = "/operations/workbench/reference.createNote";

async function recordFetches(
	page: Page,
): Promise<() => Promise<readonly string[]>> {
	await page.evaluate(`(() => {
		const fetched = [];
		const fetchOfPage = window.fetch;
		window.fetch = (input, init) => {
			fetched.push(input instanceof Request ? input.url : String(input));
			return fetchOfPage(input, init);
		};
		window.fetchedPaths = fetched;
	})()`);
	return async () =>
		z.array(z.string()).parse(await page.evaluate("window.fetchedPaths"));
}

async function createNoteCalls(
	fetched: () => Promise<readonly string[]>,
): Promise<number> {
	return (await fetched()).filter((path) => path.endsWith(CREATE_NOTE_PATH))
		.length;
}

async function openShortcuts(page: Page): Promise<Locator> {
	await runFromPalette(page, "keyboard shortcuts");
	const dialog = page.getByRole("dialog", {
		name: "Keyboard shortcuts",
		exact: true,
	});
	await dialog.waitFor();
	return dialog;
}

function shortcutOfCommand(dialog: Locator, command: string): Locator {
	return dialog.getByRole("listitem").filter({ hasText: command });
}

async function untilPersonalShortcutsLoaded(page: Page): Promise<void> {
	const dialog = await openShortcuts(page);
	await dialog.and(page.locator('[aria-busy="false"]')).waitFor();
	await page.keyboard.press("Escape");
	await dialog.waitFor({ state: "hidden" });
}

/** Ctrl+K reaches the shell only after every key pressed before it. */
async function untilKeyPressesHandled(page: Page): Promise<void> {
	const palette = await openPalette(page);
	await page.keyboard.press("Escape");
	await palette.waitFor({ state: "hidden" });
}

async function untilShortcutsAct(page: Page): Promise<void> {
	await untilCreateNoteOffered(page);
	await untilPersonalShortcutsLoaded(page);
}

const PERSONAL_SHORTCUTS = "**/api/operations/core.listShortcuts";

/**
 * Holds each request of the page for the personal shortcuts of the user until the
 * returned function lets them through.
 */
async function holdPersonalShortcuts(page: Page): Promise<() => Promise<void>> {
	const held: Route[] = [];
	let isReleased = false;
	await page.route(PERSONAL_SHORTCUTS, async (route) => {
		if (isReleased) await route.continue();
		else held.push(route);
	});
	return async () => {
		isReleased = true;
		for (const route of held) await route.continue();
	};
}

const SHORTCUT_CHANGE = "**/api/operations/core.setShortcut";

async function openShortcutsOfChooser(
	workspaceName: string,
): Promise<{ readonly page: Page; readonly dialog: Locator }> {
	const workspace = await createWorkspace(workspaceName, [
		{ user: chooserOfShortcutsId, role: "editor" },
	]);
	const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
	await logInByKeyboard(page, CHOOSER_OF_SHORTCUTS);
	return { page, dialog: await openShortcuts(page) };
}

async function startRecording(
	page: Page,
	dialog: Locator,
	command: string,
): Promise<void> {
	await dialog
		.getByRole("button", {
			name: `Change the shortcut of ${command}`,
			exact: true,
		})
		.focus();
	await page.keyboard.press("Enter");
}

describe("the command palette in a browser", () => {
	test(
		"lists the commands of the reference plugin and runs the one calling an operation, by keyboard and without violations of WCAG 2.2 AA",
		async () => {
			const workspace = await createWorkspace("Commanded", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);

			const palette = await openPalette(page);
			await palette
				.getByRole("option", { name: "Create a note", exact: false })
				.waitFor();
			const listed = await palette.getByRole("option").allTextContents();
			const violations = await wcagViolations(page);
			await page.keyboard.type("create");
			await page.keyboard.press("Enter");
			await untilCommandSays(page, "Create a note: done.");

			expect(listed).toEqual(
				expect.arrayContaining([
					"Create a noteAlt+Shift+N",
					"Show the reference summary",
					"Reset layout",
				]),
			);
			expect(violations).toEqual([]);
			expect(await notesIn(workspace)).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"runs a client action of the reference plugin that shows a closed view again",
		async () => {
			const workspace = await createWorkspace("Summarized", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await chooseLayoutAction(page, "Reference summary", "Close view");
			await tabOf(page, "sidebar", "Reference summary").waitFor({
				state: "detached",
			});

			await runFromPalette(page, "summary");

			await tabOf(page, "sidebar", "Reference summary").waitFor();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"moves through the commands with the arrow keys and closes on Escape, returning the focus",
		async () => {
			const workspace = await createWorkspace("Arrowed", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await page.getByRole("button", { name: "Commands", exact: true }).focus();

			await page.keyboard.press("Enter");
			const palette = page.getByRole("dialog", {
				name: "Commands",
				exact: true,
			});
			await palette.getByRole("option", { name: "Create a note" }).waitFor();
			await page.keyboard.press("ArrowDown");
			const selected = await palette
				.getByRole("option", { selected: true })
				.textContent();
			await page.keyboard.press("Escape");
			await palette.waitFor({ state: "hidden" });

			expect(selected).toBe("Create a noteAlt+Shift+N");
			expect(await focused(page)).toMatchObject({
				tag: "button",
				text: "Commands",
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"marks the list of commands collapsed while no command matches the query",
		async () => {
			const workspace = await createWorkspace("Collapsed", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const palette = await openPalette(page);
			const search = palette.getByRole("combobox", { name: "Search commands" });
			const expandedWhileListed = await search.getAttribute("aria-expanded");

			await page.keyboard.type("no command is called like this");
			await palette.getByText("No command matches.").waitFor();

			expect([
				expandedWhileListed,
				await search.getAttribute("aria-expanded"),
			]).toEqual(["true", "false"]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"leaves out a command whose operation the role of the user does not allow, also from its shortcut",
		async () => {
			const workspace = await createWorkspace("Viewed", [
				{ user: memberId, role: "viewer" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, MEMBER);

			const palette = await openPalette(page);
			await untilOperationsKnown(palette);
			const listed = await palette.getByRole("option").allTextContents();
			await page.keyboard.press("Escape");
			await palette.waitFor({ state: "hidden" });
			await untilPersonalShortcutsLoaded(page);
			const fetched = await recordFetches(page);
			await page.keyboard.press("Alt+Shift+N");
			await runFromPalette(page, "summary");
			await untilCommandSays(page, "Show the reference summary: done.");

			expect(listed).not.toContain("Create a noteAlt+Shift+N");
			expect(listed).toContain("Show the reference summary");
			expect(await createNoteCalls(fetched)).toBe(0);
			expect(await notesIn(workspace)).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"offers to reload when the chunk of a command was dropped with a new release, and runs the command after the reload",
		async () => {
			const workspace = await createWorkspace("Released command", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const knowCurrentRelease = await knowChunkOfAnEarlierRelease(
				page,
				"workbench/reference",
			);
			await logInByKeyboard(page, COMMANDER);
			await runCreateNoteFromPalette(page);

			const commandBar = page.getByRole("region", {
				name: "Commands and settings of the shell",
			});
			await commandBar
				.getByRole("status")
				.filter({
					hasText:
						"Create a note: The Workbench was updated. Reload the page to load this plugin.",
				})
				.waitFor();
			const reload = commandBar.getByRole("button", {
				name: "Reload",
				exact: true,
			});
			await reload.waitFor();
			const violations = await wcagViolations(page);
			const notesBeforeReload = await notesIn(workspace);
			await knowCurrentRelease();
			await reload.focus();
			await Promise.all([
				page.waitForEvent("load"),
				page.keyboard.press("Enter"),
			]);
			await page
				.getByRole("main")
				.getByRole("heading", { name: "Reference", exact: true })
				.waitFor();
			await runCreateNoteFromPalette(page);
			await untilCommandSays(page, "Create a note: done.");

			expect({
				violations,
				notesBeforeReload,
				reloadButtonsAfter: await commandBar
					.getByRole("button", { name: "Reload", exact: true })
					.count(),
				notesAfter: await notesIn(workspace),
			}).toEqual({
				violations: [],
				notesBeforeReload: 0,
				reloadButtonsAfter: 0,
				notesAfter: 1,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the keyboard shortcuts in a browser", () => {
	test(
		"runs a command by its default shortcut",
		async () => {
			const workspace = await createWorkspace("Shortcut", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await untilShortcutsAct(page);

			await page.keyboard.press("Alt+Shift+N");

			await untilCommandSays(page, "Create a note: done.");
			expect(await notesIn(workspace)).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"runs no command by its shortcut and shows the shortcuts as loading until the personal ones of the user are loaded",
		async () => {
			const workspace = await createWorkspace("Loading shortcuts", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			const releasePersonalShortcuts = await holdPersonalShortcuts(page);
			await logInByKeyboard(page, COMMANDER);
			await untilCreateNoteOffered(page);
			const fetched = await recordFetches(page);

			await page.keyboard.press("Alt+Shift+N");
			const dialog = await openShortcuts(page);
			const callsWhileLoading = await createNoteCalls(fetched);
			const loadingShown = await dialog
				.getByText("Loading your shortcuts…", { exact: true })
				.count();
			const busyWhileLoading = await dialog.getAttribute("aria-busy");
			const violations = await wcagViolations(page);
			await releasePersonalShortcuts();
			await shortcutOfCommand(dialog, "Create a note").waitFor();
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });
			await page.keyboard.press("Alt+Shift+N");
			await untilCommandSays(page, "Create a note: done.");

			expect([
				callsWhileLoading,
				loadingShown,
				busyWhileLoading,
				violations,
				await notesIn(workspace),
			]).toEqual([0, 1, "true", [], 1]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"runs no command by its shortcut and says so when the personal shortcuts of the user cannot be loaded",
		async () => {
			const workspace = await createWorkspace("Unloaded shortcuts", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await page.route(PERSONAL_SHORTCUTS, (route) =>
				route.fulfill({ status: 500 }),
			);
			await logInByKeyboard(page, COMMANDER);
			await untilCreateNoteOffered(page);
			await untilCommandSays(page, "Your shortcuts could not be loaded");
			const fetched = await recordFetches(page);

			await page.keyboard.press("Alt+Shift+N");
			const dialog = await openShortcuts(page);

			expect([
				await createNoteCalls(fetched),
				await dialog
					.getByText(
						"Your shortcuts could not be loaded. Until you reload the page, no shortcut runs a command.",
						{ exact: true },
					)
					.count(),
				await dialog
					.getByRole("button", { name: "Change the shortcut" })
					.count(),
			]).toEqual([0, 1, 0]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps a shortcut the user recorded by keyboard in place of the default one after a reload, for that user only",
		async () => {
			const workspace = await createWorkspace("Personal", [
				{ user: chooserOfShortcutsId, role: "editor" },
				{ user: colleagueId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, CHOOSER_OF_SHORTCUTS);
			const dialog = await openShortcuts(page);
			await dialog
				.getByRole("button", {
					name: "Change the shortcut of Create a note",
					exact: true,
				})
				.focus();
			await page.keyboard.press("Enter");
			await page.keyboard.press("Control+Alt+J");
			await dialog.getByText("The shortcut is saved.").waitFor();
			const recorded = await shortcutOfCommand(dialog, "Create a note")
				.getByText("Ctrl+Alt+J")
				.count();
			const violations = await wcagViolations(page);

			await reloadShell(page);
			await untilShortcutsAct(page);
			const fetched = await recordFetches(page);
			await page.keyboard.press("Alt+Shift+N");
			await untilKeyPressesHandled(page);
			const callsByDefaultAfterReload = await createNoteCalls(fetched);
			await page.keyboard.press("Control+Alt+J");
			await untilCommandSays(page, "Create a note: done.");
			const callsAfterReload = await createNoteCalls(fetched);
			const notesAfterReload = await notesIn(workspace);

			const colleague = await openShell(
				"en-US",
				inWorkspace(shellUrl, workspace),
			);
			await logInByKeyboard(colleague, COLLEAGUE);
			const colleagueDialog = await openShortcuts(colleague);
			const colleagueCreateNote = shortcutOfCommand(
				colleagueDialog,
				"Create a note",
			);
			await colleagueCreateNote.waitFor();
			const colleagueShortcut = await colleagueCreateNote
				.getByText("Alt+Shift+N")
				.count();

			expect([
				recorded,
				violations,
				callsByDefaultAfterReload,
				callsAfterReload,
				notesAfterReload,
				colleagueShortcut,
			]).toEqual([1, [], 0, 1, 1, 1]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each([
		["a text field", '<input type="text" aria-label="Typing">'],
		["a text area", '<textarea aria-label="Typing"></textarea>'],
		[
			"an editable region",
			'<div contenteditable="true" role="textbox" aria-label="Typing"></div>',
		],
	])(
		"runs no command by its shortcut while the user types in %s, but opens the palette by Ctrl+K",
		async (_field, markup) => {
			const workspace = await createWorkspace("Typing", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await untilShortcutsAct(page);
			await page.evaluate(
				`document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(markup)})`,
			);
			await page.getByRole("textbox", { name: "Typing", exact: true }).focus();
			const fetched = await recordFetches(page);

			await page.keyboard.press("Alt+Shift+N");
			await runFromPalette(page, "summary");
			await untilCommandSays(page, "Show the reference summary: done.");

			expect(await createNoteCalls(fetched)).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"refuses a shortcut another command has and the one that opens the palette",
		async () => {
			const workspace = await createWorkspace("Taken", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const dialog = await openShortcuts(page);
			const change = dialog.getByRole("button", {
				name: "Change the shortcut of Show the reference summary",
				exact: true,
			});

			await change.focus();
			await page.keyboard.press("Enter");
			await page.keyboard.press("Alt+Shift+N");
			await dialog
				.getByText("Alt+Shift+N is already the shortcut of Create a note.")
				.waitFor();
			await page.keyboard.press("Control+K");

			await dialog
				.getByText("Ctrl+K opens the commands and cannot be chosen.")
				.waitFor();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test.each([320, 390, 768])(
		"keeps every text and button of the dialog inside it in a viewport %i px wide, with refused keys and an own shortcut",
		async (width) => {
			const chooser = {
				name: `reflowchooser${width}`,
				password: "correct horse staple battery shortcuts",
			};
			const chooserId = await createShellUser(chooser);
			const workspace = await createWorkspace(`Shortcuts ${width}`, [
				{ user: chooserId, role: "editor" },
			]);
			const page = await openShellAt(
				"de-DE",
				width,
				inWorkspace(shellUrl, workspace),
			);
			await logInInGermanByKeyboard(page, chooser);
			await page.getByRole("button", { name: "Tastenkürzel" }).click();
			const dialog = page.getByRole("dialog", { name: "Tastenkürzel" });
			await dialog
				.getByRole("button", { name: "Tastenkürzel von Notiz anlegen ändern" })
				.focus();
			await page.keyboard.press("Enter");
			await page.keyboard.press("Control+Alt+J");
			await dialog.getByText("Das Tastenkürzel ist gespeichert.").waitFor();
			await dialog
				.getByRole("button", {
					name: "Tastenkürzel von Zusammenfassung der Referenz zeigen ändern",
				})
				.focus();
			await page.keyboard.press("Enter");
			await page.keyboard.press("Control+K");
			await dialog
				.getByText("Ctrl+K öffnet die Commands und lässt sich nicht wählen.")
				.waitFor();

			const fit = await dialog.evaluate<
				MeasuredFit,
				void,
				HTMLElement & MeasuredElement
			>((shown) => {
				const around = shown.getBoundingClientRect();
				const elements = [...shown.querySelectorAll("*")].filter((element) =>
					element.checkVisibility(),
				);
				return {
					overflow: shown.scrollWidth - shown.clientWidth,
					outsideTheDialog: elements
						.filter((element) => {
							const own = element.getBoundingClientRect();
							return own.left < around.left - 1 || own.right > around.right + 1;
						})
						.map((element) => element.textContent),
					overflowingThemselves: elements
						.filter(
							(element) =>
								element.scrollWidth > element.clientWidth + 1 &&
								element.clientWidth > 0,
						)
						.map((element) => element.textContent),
				};
			});

			expect(fit).toEqual({
				overflow: 0,
				outsideTheDialog: [],
				overflowingThemselves: [],
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"stops asking for the keys once a shortcut is chosen, while it is being saved",
		async () => {
			const { page, dialog } = await openShortcutsOfChooser("Saving");
			const releaseChange = await holdRequests(page, SHORTCUT_CHANGE, "");
			await startRecording(page, dialog, "Show the reference summary");
			const sent = page.waitForRequest(SHORTCUT_CHANGE);

			await page.keyboard.press("Control+Alt+U");
			await sent;
			const whileSaving = await dialog.getByRole("status").textContent();
			await releaseChange();
			await dialog.getByText("The shortcut is saved.").waitFor();

			expect(whileSaving).toBe("");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"says nothing of a change answered after the dialog was closed when it opens again",
		async () => {
			const { page, dialog } = await openShortcutsOfChooser("Closed");
			const releaseChange = await holdRequests(page, SHORTCUT_CHANGE, "");
			await startRecording(page, dialog, "Show the reference summary");
			const sent = page.waitForRequest(SHORTCUT_CHANGE);
			await page.keyboard.press("Control+Alt+I");
			await sent;
			await page.keyboard.press("Escape");
			await dialog.waitFor({ state: "hidden" });

			await releaseChange();
			const reopened = await openShortcuts(page);
			await shortcutOfCommand(reopened, "Show the reference summary")
				.getByText("Ctrl+Alt+I")
				.waitFor();

			expect(await reopened.getByRole("status").textContent()).toBe("");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps asking for the keys of a command when an earlier change is answered meanwhile",
		async () => {
			const { page, dialog } = await openShortcutsOfChooser("Meanwhile");
			const releaseChange = await holdRequests(page, SHORTCUT_CHANGE, "");
			await startRecording(page, dialog, "Show the reference summary");
			const sent = page.waitForRequest(SHORTCUT_CHANGE);
			await page.keyboard.press("Control+Alt+O");
			await sent;
			await startRecording(page, dialog, "Create a note");
			const asked = await dialog.getByRole("status").textContent();

			await releaseChange();
			await shortcutOfCommand(dialog, "Show the reference summary")
				.getByText("Ctrl+Alt+O")
				.waitFor();

			expect([asked, await dialog.getByRole("status").textContent()]).toEqual([
				"Press the keys of the new shortcut of Create a note. Escape cancels.",
				"Press the keys of the new shortcut of Create a note. Escape cancels.",
			]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

async function registerLinkedObjects(workspace: string): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			('workbench/reference', 'note', ${`${workspace}-note`}, ${workspace}, 'Minutes'),
			('workbench/tasks', 'task', ${`${workspace}-task`}, ${workspace}, 'Send the minutes')`;
	await database.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id)
		VALUES (${workspace}, 'workbench/tasks', 'task', ${`${workspace}-task`}, 'workbench/tasks.derived-from',
			'workbench/reference', 'note', ${`${workspace}-note`})`;
}

async function registerMoreThanAPageOfLinks(workspace: string): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title)
		SELECT 'workbench/tasks', 'task', ${workspace} || '-task-' || lpad(n::text, 3, '0'), ${workspace}::uuid, 'Task ' || lpad(n::text, 3, '0')
		FROM generate_series(1, 101) AS n`;
	await database.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id)
		SELECT ${workspace}::uuid, 'workbench/tasks', 'task', ${workspace} || '-task-' || lpad(n::text, 3, '0'), 'workbench/tasks.derived-from',
			'workbench/reference', 'note', ${`${workspace}-note`}
		FROM generate_series(1, 101) AS n
		UNION ALL
		SELECT ${workspace}::uuid, 'workbench/reference', 'note', ${`${workspace}-note`}, 'workbench/tasks.derived-from',
			'workbench/tasks', 'task', ${workspace} || '-task-' || lpad(n::text, 3, '0')
		FROM generate_series(1, 101) AS n`;
}

async function unregisterTask(workspace: string): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`
		DELETE FROM core.objects WHERE plugin = 'workbench/tasks' AND id = ${`${workspace}-task`}`;
}

async function leaveWorkspace(workspace: string, user: string): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`
		DELETE FROM core.memberships
		WHERE workspace_id = ${workspace} AND actor_kind = 'user' AND actor_id = ${user}`;
}

async function openLinksOf(page: Page, title: string): Promise<Locator> {
	await runFromPalette(page, "links of an object");
	const dialog = page.getByRole("dialog", { name: "Links", exact: true });
	await dialog
		.getByRole("textbox", { name: "Find an object by the start of its title" })
		.fill(title.slice(0, 3));
	await dialog.getByRole("button", { name: "Find", exact: true }).click();
	await dialog.getByRole("button", { name: title, exact: true }).click();
	await dialog.getByRole("heading", { name: title, exact: true }).waitFor();
	return dialog;
}

async function registerSecondMinutes(workspace: string): Promise<void> {
	if (database === undefined) throw new Error("the database is missing");
	await database.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			('workbench/reference', 'note', ${`${workspace}-monday`}, ${workspace}, 'Minutes of Monday')`;
}

const LINK_LISTS = /\/operations\/core\.list(Links|Backlinks)$/;

const OBJECT_SEARCH = "**/operations/core.searchObjects";

async function holdRequests(
	page: Page,
	url: string | RegExp,
	marker: string,
): Promise<() => Promise<void>> {
	const held: Route[] = [];
	let isReleased = false;
	await page.route(url, async (route) => {
		if (isReleased || !(route.request().postData() ?? "").includes(marker))
			await route.continue();
		else held.push(route);
	});
	return async () => {
		isReleased = true;
		for (const route of held) await route.continue();
	};
}

async function findObjects(dialog: Locator, query: string): Promise<void> {
	await dialog
		.getByRole("textbox", { name: "Find an object by the start of its title" })
		.fill(query);
	await dialog.getByRole("button", { name: "Find", exact: true }).click();
}

describe("the links in a browser", () => {
	test(
		"shows the backlinks of an object and an object that was unregistered meanwhile as not available",
		async () => {
			const workspace = await createWorkspace("Links", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const dialog = await openLinksOf(page, "Minutes");
			const backlink = dialog.getByRole("button", {
				name: "workbench/tasks.derived-from: Send the minutes",
				exact: true,
			});
			await backlink.waitFor();
			const violations = await wcagViolations(page);

			await unregisterTask(workspace);
			await backlink.click();

			await dialog.getByText("Object not available", { exact: true }).waitFor();
			expect(violations).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"loads the next page of links and of backlinks on request until none is left",
		async () => {
			const workspace = await createWorkspace("Links paged", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			await registerMoreThanAPageOfLinks(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const dialog = await openLinksOf(page, "Minutes");
			const links = dialog.getByRole("region", { name: "Links", exact: true });
			const backlinks = dialog.getByRole("region", {
				name: "Backlinks",
				exact: true,
			});
			const moreLinks = links.getByRole("button", {
				name: "Load more links",
				exact: true,
			});
			const moreBacklinks = backlinks.getByRole("button", {
				name: "Load more backlinks",
				exact: true,
			});
			const lastTask = "workbench/tasks.derived-from: Task 101";
			await moreLinks.waitFor();
			await moreBacklinks.waitFor();
			const firstPages = {
				links: await links.getByRole("listitem").count(),
				backlinks: await backlinks.getByRole("listitem").count(),
			};

			await moreLinks.focus();
			await page.keyboard.press("Enter");
			await moreBacklinks.click();
			await links
				.getByRole("button", { name: lastTask, exact: true })
				.waitFor();
			await backlinks
				.getByRole("button", { name: lastTask, exact: true })
				.waitFor();

			expect({
				firstPages,
				links: await links.getByRole("listitem").count(),
				backlinks: await backlinks.getByRole("listitem").count(),
				moreButtons: await dialog
					.getByRole("button", { name: /^Load more/ })
					.count(),
			}).toEqual({
				firstPages: { links: 100, backlinks: 100 },
				links: 101,
				backlinks: 102,
				moreButtons: 0,
			});
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"drops a further page of links that arrives after the user closed the dialog and opened the object again",
		async () => {
			const workspace = await createWorkspace("Links paged and closed", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			await registerMoreThanAPageOfLinks(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const held: Route[] = [];
			await page.route(/\/operations\/core\.listLinks$/, async (route) => {
				if ((route.request().postData() ?? "").includes('"cursor":null'))
					await route.continue();
				else held.push(route);
			});
			const dialog = await openLinksOf(page, "Minutes");
			const links = dialog.getByRole("region", { name: "Links", exact: true });
			await links
				.getByRole("button", { name: "Load more links", exact: true })
				.click();
			await dialog
				.getByRole("button", { name: "Close links", exact: true })
				.click();
			await dialog.waitFor({ state: "hidden" });
			await openLinksOf(page, "Minutes");
			await links
				.getByRole("button", { name: "Load more links", exact: true })
				.waitFor();
			const lateAnswer = page.waitForResponse(/core\.listLinks$/);

			for (const route of held) await route.continue();
			await lateAnswer;
			await findObjects(dialog, "Nothing");
			await dialog
				.getByText("No object has a title that starts like this.", {
					exact: true,
				})
				.waitFor();

			expect(await links.getByRole("listitem").count()).toBe(100);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps the object the user opened last when the links of one opened before answer later",
		async () => {
			const workspace = await createWorkspace("Links opened twice", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			await registerSecondMinutes(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await runFromPalette(page, "links of an object");
			const dialog = page.getByRole("dialog", { name: "Links", exact: true });
			const release = await holdRequests(
				page,
				LINK_LISTS,
				`"id":"${workspace}-note"`,
			);
			await findObjects(dialog, "Min");
			await dialog
				.getByRole("button", { name: "Minutes", exact: true })
				.click();
			await dialog
				.getByRole("button", { name: "Minutes of Monday", exact: true })
				.click();
			await dialog
				.getByRole("heading", { name: "Minutes of Monday", exact: true })
				.waitFor();
			const earlierAnswers = Promise.all([
				page.waitForResponse(/core\.listLinks$/),
				page.waitForResponse(/core\.listBacklinks$/),
			]);

			await release();
			await earlierAnswers;
			await findObjects(dialog, "Nothing");
			await dialog
				.getByText("No object has a title that starts like this.", {
					exact: true,
				})
				.waitFor();

			expect(
				await dialog.getByRole("heading", { level: 3 }).allTextContents(),
			).toEqual(["Minutes of Monday"]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"keeps the objects of the search the user started last when one started before answers later",
		async () => {
			const workspace = await createWorkspace("Links searched twice", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await runFromPalette(page, "links of an object");
			const dialog = page.getByRole("dialog", { name: "Links", exact: true });
			const release = await holdRequests(page, OBJECT_SEARCH, '"query":"Min"');
			await findObjects(dialog, "Min");
			await findObjects(dialog, "Sen");
			const sendTheMinutes = dialog.getByRole("button", {
				name: "Send the minutes",
				exact: true,
			});
			await sendTheMinutes.waitFor();
			const earlierAnswer = page.waitForResponse(/core\.searchObjects$/);

			await release();
			await earlierAnswer;
			await sendTheMinutes.click();
			await dialog
				.getByRole("heading", { name: "Send the minutes", exact: true })
				.waitFor();

			expect(
				await dialog
					.getByRole("button", { name: "Minutes", exact: true })
					.count(),
			).toBe(0);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"drops the answers to an opening and a search that arrive after the user closed the dialog",
		async () => {
			const workspace = await createWorkspace("Links closed early", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			await runFromPalette(page, "links of an object");
			const dialog = page.getByRole("dialog", { name: "Links", exact: true });
			const releaseLinks = await holdRequests(
				page,
				LINK_LISTS,
				`"id":"${workspace}-note"`,
			);
			const releaseSearch = await holdRequests(
				page,
				OBJECT_SEARCH,
				'"query":"Sen"',
			);
			await findObjects(dialog, "Min");
			await dialog
				.getByRole("button", { name: "Minutes", exact: true })
				.click();
			await dialog
				.getByText("The links are loading…", { exact: true })
				.waitFor();
			await findObjects(dialog, "Sen");
			await dialog
				.getByRole("button", { name: "Close links", exact: true })
				.click();
			await dialog.waitFor({ state: "hidden" });
			const lateAnswers = Promise.all([
				page.waitForResponse(/core\.listLinks$/),
				page.waitForResponse(/core\.listBacklinks$/),
				page.waitForResponse(/core\.searchObjects$/),
			]);

			await releaseLinks();
			await releaseSearch();
			await lateAnswers;
			await runFromPalette(page, "summary");
			await untilCommandSays(page, "Show the reference summary: done.");
			await runFromPalette(page, "links of an object");
			await dialog.waitFor();

			expect({
				headings: await dialog.getByRole("heading", { level: 3 }).count(),
				found: await dialog
					.getByRole("button", { name: "Send the minutes", exact: true })
					.count(),
			}).toEqual({ headings: 0, found: 0 });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"shows links as not loaded, not the object as not available, once the user is no longer a member of the workspace",
		async () => {
			const workspace = await createWorkspace("Links left", [
				{ user: commanderId, role: "viewer" },
			]);
			await registerLinkedObjects(workspace);
			const page = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(page, COMMANDER);
			const dialog = await openLinksOf(page, "Minutes");
			const backlink = dialog.getByRole("button", {
				name: "workbench/tasks.derived-from: Send the minutes",
				exact: true,
			});
			await backlink.waitFor();

			await leaveWorkspace(workspace, commanderId);
			await backlink.click();
			const answer = dialog.getByText(
				/^(The links could not be loaded\.|Object not available)$/,
			);
			await answer.waitFor();

			expect(await answer.textContent()).toBe("The links could not be loaded.");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("live updates in a browser", () => {
	test(
		"show a note one member creates in the reference view of another member without reloading",
		async () => {
			const workspace = await createWorkspace("Live", [
				{ user: commanderId, role: "editor" },
				{ user: colleagueId, role: "viewer" },
			]);
			const creating = await openShell(
				"en-US",
				inWorkspace(shellUrl, workspace),
			);
			await logInByKeyboard(creating, COMMANDER);
			const watching = await openShell(
				"en-US",
				inWorkspace(shellUrl, workspace),
			);
			await logInByKeyboard(watching, COLLEAGUE);
			const notes = watching
				.getByRole("main")
				.getByRole("list", { name: "Notes of this workspace" });
			await watching
				.getByRole("main")
				.getByText("This workspace has no notes yet.")
				.waitFor();

			const palette = await openPalette(creating);
			await untilOperationsKnown(palette);
			await creating.keyboard.type("create");
			await creating.keyboard.press("Enter");
			await notes.getByText("Untitled note").waitFor();

			expect(await notes.getByRole("listitem").allTextContents()).toEqual([
				"Untitled note",
			]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"list in the reference view only the notes of the workspace the user switched to",
		async () => {
			const noted = await createWorkspace("Noted", [
				{ user: commanderId, role: "editor" },
			]);
			const empty = await createWorkspace("Empty", [
				{ user: commanderId, role: "editor" },
			]);
			const page = await openShell("en-US", inWorkspace(shellUrl, noted));
			await logInByKeyboard(page, COMMANDER);
			await runFromPalette(page, "create");
			const main = page.getByRole("main");
			const notes = main.getByRole("list", { name: "Notes of this workspace" });
			await notes.getByText("Untitled note").waitFor();

			const workspaces = page.getByRole("combobox", { name: "Workspace" });
			await workspaces.selectOption(empty);
			await main.getByText("This workspace has no notes yet.").waitFor();
			const notesOfEmpty = await notes.count();
			await workspaces.selectOption(noted);
			await notes.getByText("Untitled note").waitFor();

			expect({
				notesOfEmpty,
				notesOfNoted: await notes.getByRole("listitem").allTextContents(),
			}).toEqual({ notesOfEmpty: 0, notesOfNoted: ["Untitled note"] });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"show two members working in the same note with cursor and selection, and remove presence when one leaves",
		async () => {
			const workspace = await createWorkspace("Presence", [
				{ user: commanderId, role: "editor" },
				{ user: colleagueId, role: "viewer" },
			]);
			const first = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(first, COMMANDER);
			const palette = await openPalette(first);
			await untilOperationsKnown(palette);
			await first.keyboard.type("create");
			await first.keyboard.press("Enter");
			const firstMain = first.getByRole("main");
			const firstNoteButton = firstMain
				.getByRole("list", { name: "Notes of this workspace" })
				.getByRole("button", { name: "Untitled note" });
			await firstNoteButton.waitFor();

			const second = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(second, COLLEAGUE);
			const secondMain = second.getByRole("main");
			const secondNoteButton = secondMain
				.getByRole("list", { name: "Notes of this workspace" })
				.getByRole("button", { name: "Untitled note" });
			await secondNoteButton.waitFor();

			await firstNoteButton.click();
			await secondNoteButton.click();

			const firstPresence = firstMain.getByRole("list", {
				name: "Present in this note",
			});
			const secondPresence = secondMain.getByRole("list", {
				name: "Present in this note",
			});
			await firstPresence.getByText(colleagueId).waitFor();
			await secondPresence.getByText(commanderId).waitFor();

			const firstDraft = firstMain.getByLabel("Working copy of the note");
			await firstDraft.click();
			await first.keyboard.press("Home");
			for (let step = 0; step < 4; step += 1)
				await first.keyboard.press("Shift+ArrowRight");

			await secondPresence
				.getByText(`${commanderId}: cursor 4, selection {"start":0,"end":4}`)
				.waitFor();
			const violations = await wcagViolations(first);

			await firstMain.getByRole("button", { name: "Leave note" }).click();
			await secondPresence
				.getByText(commanderId)
				.waitFor({ state: "detached" });

			expect(violations).toEqual([]);
			expect(
				await secondPresence.getByRole("listitem").allTextContents(),
			).toEqual([`${colleagueId}: cursor 0, selection {"start":0,"end":0}`]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"let two members edit the body of the same note and show each the other's text",
		async () => {
			const workspace = await createWorkspace("Collab", [
				{ user: commanderId, role: "editor" },
				{ user: colleagueId, role: "editor" },
			]);
			const first = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(first, COMMANDER);
			const palette = await openPalette(first);
			await untilOperationsKnown(palette);
			await first.keyboard.type("create");
			await first.keyboard.press("Enter");
			const firstMain = first.getByRole("main");
			await firstMain
				.getByRole("list", { name: "Notes of this workspace" })
				.getByRole("button", { name: "Untitled note" })
				.click();
			const second = await openShell("en-US", inWorkspace(shellUrl, workspace));
			await logInByKeyboard(second, COLLEAGUE);
			const secondMain = second.getByRole("main");
			await secondMain
				.getByRole("list", { name: "Notes of this workspace" })
				.getByRole("button", { name: "Untitled note" })
				.click();
			const firstBody = firstMain.getByLabel("Body of the note");
			const secondBody = secondMain.getByLabel("Body of the note");
			await firstBody.waitFor();
			await secondBody.waitFor();

			await firstBody.click();
			await first.keyboard.type("Hello");
			await untilBodyIs(second, "Hello");
			await secondBody.click();
			await second.keyboard.press("End");
			await second.keyboard.type(" world");
			await untilBodyIs(first, "Hello world");
			await untilBodyIs(second, "Hello world");
			const violations = await wcagViolations(first);

			expect(violations).toEqual([]);
			expect([
				await firstBody.inputValue(),
				await secondBody.inputValue(),
			]).toEqual(["Hello world", "Hello world"]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

/**
 * The document of the page, as far as `untilBodyIs` reads it: Playwright
 * runs the function of `waitForFunction` in the browser, and the Content
 * Security Policy of the shell refuses the same code passed as a string.
 */
declare const document: {
	querySelectorAll(selector: string): Iterable<{ readonly value: string }>;
};

async function untilBodyIs(page: Page, text: string): Promise<void> {
	await page.waitForFunction(
		(expected) =>
			Array.from(document.querySelectorAll("main textarea")).some(
				(area) => area.value === expected,
			),
		text,
	);
}
