/**
 * The confirmation after "<plugin> aktivieren" follows `isRestartPending` of `core.activatePlugin` (README
 * "Plugin-Verwaltung", issue #200):
 *
 * - The table "Installierte Plugins" lists the three built-in plugins, rows found by their accessible name
 *   (`workbench reference …`): the visible cells split publisher and name.
 * - `workbench/tasks`, inactive since the start: activating it needs a restart, the status keeps
 *   "… ist als aktiv markiert und wird nach dem Neustart geladen.", the answer says `isRestartPending: true`.
 *   It is deactivated again, so "Kein Neustart steht aus." returns.
 * - `workbench/reference`, active and loaded: deactivated without a restart (row, restart pending,
 *   `core.plugins.active`, audit `core.deactivatePlugin`) and activated again, it keeps running. The status says "… ist wieder als aktiv markiert; dafür steht kein Neustart aus." and promises
 *   no restart, the answer says `isRestartPending: false`, the row is "Aktiv" and no restart is pending.
 * - The same reactivation in a second browser context with an English `navigator.languages` shows the
 *   English text.
 *
 * A missing `core.plugins` row fails a check instead of counting as inactive. Every viewport ends on the
 * baseline (`default-layout` and `reference` active, `tasks` inactive).
 */
import type { Harness, Journey, Locator, Page } from "../drive.ts";

const NEEDS_RESTART = "workbench/tasks";
const RUNNING = "workbench/reference";
const BUILT_IN = ["workbench/default-layout", RUNNING, NEEDS_RESTART];
const PROMISED_RESTART = "wird nach dem Neustart geladen";
const ACTIVATED_AFTER_RESTART = `${NEEDS_RESTART} ist als aktiv markiert und wird nach dem Neustart geladen.`;
const ACTIVATED_AGAIN = `${RUNNING} ist wieder als aktiv markiert; dafür steht kein Neustart aus.`;
const ACTIVATED_AGAIN_EN = `${RUNNING} is marked active again; no restart is pending for it.`;
const NO_RESTART_PENDING = "Kein Neustart steht aus.";
const RESTART_PENDING = "Ein Neustart steht aus:";

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

async function openAdministration(page: Page, url: string): Promise<void> {
	await page.goto(`${url}?page=plugins`);
	await page
		.getByRole("table", { name: "Installierte Plugins" })
		.waitFor({ timeout: 15_000 });
}

/** `core.plugins.active` of `plugin`; a missing row is an error, not "inactive". */
async function isMarkedActive(h: Harness, plugin: string): Promise<boolean> {
	const [publisher, name] = plugin.split("/");
	const [row] = await h.query(
		`SELECT active FROM core.plugins WHERE publisher = '${publisher}' AND name = '${name}'`,
	);
	if (typeof row?.active !== "boolean")
		throw new Error(`core.plugins has no row for ${plugin}`);
	return row.active;
}

type Toggle = "core.activatePlugin" | "core.deactivatePlugin";

async function succeeded(
	h: Harness,
	operation: Toggle,
	plugin: string,
): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE operation = '${operation}' AND result = 'succeeded' AND subject_plugin = '${plugin}'`,
	);
	return Number(row?.n);
}

/** Clicks "<plugin> aktivieren" and returns the parsed answer of `core.activatePlugin`. */
async function activate(page: Page, plugin: string): Promise<unknown> {
	const answer = page.waitForResponse((response) =>
		response.url().endsWith("/api/operations/core.activatePlugin"),
	);
	await page.getByRole("button", { name: `${plugin} aktivieren` }).click();
	return (await answer).json();
}

/** Clicks "<plugin> deaktivieren" and waits until the row offers "aktivieren" again. */
async function deactivate(page: Page, plugin: string): Promise<void> {
	await page.getByRole("button", { name: `${plugin} deaktivieren` }).click();
	await page
		.getByRole("button", { name: `${plugin} aktivieren` })
		.waitFor({ timeout: 10_000 });
}

function isRestartPending(body: unknown): unknown {
	return typeof body === "object" && body !== null && "isRestartPending" in body
		? body.isRestartPending
		: undefined;
}

/** The row of `plugin` in "Installierte Plugins", by its accessible name ("workbench reference …"). */
function rowOf(page: Page, plugin: string): Locator {
	return page
		.getByRole("table", { name: "Installierte Plugins" })
		.getByRole("row", { name: new RegExp(`^${plugin.replace("/", " ")} `) });
}

/** The text of the column "Zustand" (fourth cell) in the row of `plugin`. */
async function stateOf(page: Page, plugin: string): Promise<string> {
	const cells = await rowOf(page, plugin).getByRole("cell").allTextContents();
	return cells[3]?.trim() ?? "";
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
	await page.evaluate((value) => {
		if (value === "dark") document.documentElement.dataset.theme = "dark";
		else delete document.documentElement.dataset.theme;
	}, theme);
}

const journey: Journey = {
	title: "Bestätigung nach dem Aktivieren mit und ohne ausstehenden Neustart",
	session: "admin",
	async run(h) {
		const { page, state } = h;
		await openAdministration(page, state.URL);
		await h.proves(
			`baseline: the table lists the built-in plugins, ${RUNNING} active, ${NEEDS_RESTART} inactive, "${NO_RESTART_PENDING}"`,
			async () => {
				for (const plugin of BUILT_IN) {
					await rowOf(page, plugin).waitFor({ timeout: 1000 });
				}
				expectEqual("reference", await isMarkedActive(h, RUNNING), true);
				expectEqual("tasks", await isMarkedActive(h, NEEDS_RESTART), false);
				await page
					.getByText(NO_RESTART_PENDING, { exact: true })
					.waitFor({ timeout: 1000 });
			},
		);
		await h.capture("baseline");

		// 1. isRestartPending: true — a plugin inactive since the start.
		const tasksBefore = await succeeded(
			h,
			"core.activatePlugin",
			NEEDS_RESTART,
		);
		const tasksAnswer = await activate(page, NEEDS_RESTART);
		await h.proves(
			`activating ${NEEDS_RESTART} keeps the text "${ACTIVATED_AFTER_RESTART}"`,
			async () => {
				await page
					.getByRole("status")
					.filter({ hasText: ACTIVATED_AFTER_RESTART })
					.waitFor({ timeout: 1000 });
			},
		);
		await h.proves(
			"core.activatePlugin answers isRestartPending: true, the row says 'Aktiv nach dem Neustart' and a restart is pending",
			async () => {
				expectEqual("isRestartPending", isRestartPending(tasksAnswer), true);
				expectEqual(
					"Zustand",
					await stateOf(page, NEEDS_RESTART),
					"Aktiv nach dem Neustart",
				);
				await page.getByText(RESTART_PENDING).waitFor({ timeout: 1000 });
			},
		);
		await h.proves(
			`core.plugins marks ${NEEDS_RESTART} active and the audit log has one more succeeded core.activatePlugin`,
			async () => {
				expectEqual("active", await isMarkedActive(h, NEEDS_RESTART), true);
				expectEqual(
					"activations",
					await succeeded(h, "core.activatePlugin", NEEDS_RESTART),
					tasksBefore + 1,
				);
			},
		);
		await h.capture("tasks-activated-restart-pending");
		await deactivate(page, NEEDS_RESTART);
		await h.proves(
			`${NEEDS_RESTART} deactivated again: "${NO_RESTART_PENDING}"`,
			async () => {
				expectEqual("active", await isMarkedActive(h, NEEDS_RESTART), false);
				await page
					.getByText(NO_RESTART_PENDING, { exact: true })
					.waitFor({ timeout: 1000 });
			},
		);

		// 2. isRestartPending: false — a running plugin deactivated and activated again before a restart.
		const deactivationsBefore = await succeeded(
			h,
			"core.deactivatePlugin",
			RUNNING,
		);
		await deactivate(page, RUNNING);
		await h.proves(
			`${RUNNING} deactivated: the row says 'Inaktiv nach dem Neustart' and a restart is pending`,
			async () => {
				expectEqual(
					"Zustand",
					await stateOf(page, RUNNING),
					"Inaktiv nach dem Neustart",
				);
				await page.getByText(RESTART_PENDING).waitFor({ timeout: 1000 });
			},
		);
		await h.proves(
			`core.plugins marks ${RUNNING} inactive and the audit log has one more succeeded core.deactivatePlugin`,
			async () => {
				expectEqual("active", await isMarkedActive(h, RUNNING), false);
				expectEqual(
					"deactivations",
					await succeeded(h, "core.deactivatePlugin", RUNNING),
					deactivationsBefore + 1,
				);
			},
		);
		await h.capture("reference-deactivated");
		const referenceBefore = await succeeded(h, "core.activatePlugin", RUNNING);
		const referenceAnswer = await activate(page, RUNNING);
		await h.proves(
			`activating ${RUNNING} again says "${ACTIVATED_AGAIN}"`,
			async () => {
				await page
					.getByRole("status")
					.filter({ hasText: ACTIVATED_AGAIN })
					.waitFor({ timeout: 1000 });
			},
		);
		await h.proves(
			`no text on the page promises "${PROMISED_RESTART}"`,
			async () => {
				expectEqual(
					"matches",
					await page.getByText(PROMISED_RESTART).count(),
					0,
				);
			},
		);
		await h.proves(
			`core.activatePlugin answers isRestartPending: false, the row says 'Aktiv' and "${NO_RESTART_PENDING}"`,
			async () => {
				expectEqual(
					"isRestartPending",
					isRestartPending(referenceAnswer),
					false,
				);
				expectEqual("Zustand", await stateOf(page, RUNNING), "Aktiv");
				await page
					.getByText(NO_RESTART_PENDING, { exact: true })
					.waitFor({ timeout: 1000 });
			},
		);
		await h.proves(
			`core.plugins marks ${RUNNING} active and the audit log has one more succeeded core.activatePlugin`,
			async () => {
				expectEqual("active", await isMarkedActive(h, RUNNING), true);
				expectEqual(
					"activations",
					await succeeded(h, "core.activatePlugin", RUNNING),
					referenceBefore + 1,
				);
			},
		);
		await page
			.getByRole("status")
			.filter({ hasText: ACTIVATED_AGAIN })
			.scrollIntoViewIfNeeded();
		await h.capture("reference-activated-again");
		await setTheme(page, "dark");
		await h.capture("reference-activated-again-dark");
		await setTheme(page, "light");

		// 3. The same in English: a second context whose browser prefers en-US, same session cookie.
		const browser = h.context.browser();
		if (browser === null) throw new Error("the context has no browser");
		const english = await browser.newContext({
			locale: "en-US",
			viewport: page.viewportSize() ?? undefined,
			storageState: await h.context.storageState(),
		});
		try {
			const tab = await english.newPage();
			await tab.goto(`${state.URL}?page=plugins`);
			await tab
				.getByRole("table", { name: "Installed plugins" })
				.waitFor({ timeout: 15_000 });
			await tab.getByRole("button", { name: `Deactivate ${RUNNING}` }).click();
			const activateButton = tab.getByRole("button", {
				name: `Activate ${RUNNING}`,
			});
			await activateButton.waitFor({ timeout: 10_000 });
			await activateButton.click();
			await h.proves(
				`in English, activating ${RUNNING} again says "${ACTIVATED_AGAIN_EN}" and nothing says "loaded after the restart"`,
				async () => {
					await tab
						.getByRole("status")
						.filter({ hasText: ACTIVATED_AGAIN_EN })
						.waitFor({ timeout: 1000 });
					expectEqual(
						"matches",
						await tab.getByText("loaded after the restart").count(),
						0,
					);
					expectEqual("active", await isMarkedActive(h, RUNNING), true);
				},
			);
			await h.captureTab(tab, "en-reference-activated-again");
		} finally {
			await english.close();
		}
	},
};

export default journey;
