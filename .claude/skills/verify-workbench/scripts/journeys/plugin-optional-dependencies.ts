/**
 * Activating a plugin names its optional dependencies as a hint (README "Plugin-Verwaltung", ADR-0074
 * "Aktivierung"): the fixture `acme/gallery` from `build-gallery-source.sh` names one optional dependency per
 * state. On the baseline of a run that is `workbench/reference` active, `workbench/tasks` inactive,
 * `workbench/default-layout` (0.1.0 against ^2.0.0) version_mismatch and two acme plugins not_installed.
 *
 * Per viewport: add the source and install the fixture if this run has not yet, activate it by keyboard and
 * prove the status, the region "Optionale Abhängigkeiten" (inside the status, no alert), the items in ID order
 * with marker and state, the closing hint, the focus, the `core.activatePlugin` answer, `core.plugins.active`
 * and the audit row; axe WCAG 2.2 AA in the light and the dark theme. Then a plugin without optional
 * dependencies (`workbench/reference`, deactivated and activated again before a restart, so it keeps running)
 * shows the status without the region and without a restart promise.
 * Last, it deactivates the fixture again, so the next viewport starts from the same state.
 *
 * Needs `build-gallery-source.sh <run-id>` before. Leaves `acme/gallery` installed but inactive and the source
 * `acme` behind: doctor.sh stays ok, but `plugin-sources` and the empty state of "Quellen" need a separate run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/gallery";
const VERSION = "0.1.0";
const WITHOUT_OPTIONAL = "workbench/reference";
const AXE_SOURCE = join(
	import.meta.dir,
	"..",
	"..",
	"..",
	"..",
	"..",
	"packages/core/node_modules/axe-core/axe.min.js",
);
const WCAG_2_2_AA = [
	"wcag2a",
	"wcag2aa",
	"wcag21a",
	"wcag21aa",
	"wcag22a",
	"wcag22aa",
];

const MISSING = "einige Funktionen fehlen";
/** In the order the administration lists them: by plugin ID. */
const EXPECTED = [
	{
		plugin: "acme/bildergalerie-erweiterung-mit-langem-namen",
		range: "^1.0.0",
		state: "not_installed",
		text: `nicht installiert – ${MISSING}`,
	},
	{
		plugin: "acme/maps",
		range: "^1.0.0",
		state: "not_installed",
		text: `nicht installiert – ${MISSING}`,
	},
	{
		plugin: "workbench/default-layout",
		range: "^2.0.0",
		state: "version_mismatch",
		text: `installierte Version passt nicht – ${MISSING}`,
	},
	{
		plugin: "workbench/reference",
		range: "*",
		state: "active",
		text: "aktiv",
	},
	{
		plugin: "workbench/tasks",
		range: "*",
		state: "inactive",
		text: `installiert, aber nicht aktiv – ${MISSING}`,
	},
] as const;
const ACTIVATED = `${PLUGIN} ist als aktiv markiert und wird nach dem Neustart geladen.`;
/** `workbench/reference` keeps running, so `core.activatePlugin` answers `isRestartPending: false`. */
const ACTIVATED_AGAIN_WITHOUT_OPTIONAL = `${WITHOUT_OPTIONAL} ist wieder als aktiv markiert; dafür steht kein Neustart aus.`;
const HINT =
	"Die fehlenden Funktionen kommen hinzu, sobald du die Plugins installierst oder aktivierst und die Instanz neu startest.";

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

/** Serves the built source on 127.0.0.1. */
function startSource(runDirectory: string) {
	const root = join(runDirectory, "gallery-source", VERSION);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/workbench-source.json")
				return new Response(
					readFileSync(join(root, "workbench-source.json"), "utf8").replaceAll(
						"http://127.0.0.1:9/",
						`http://127.0.0.1:${server.port}/`,
					),
					{ headers: { "content-type": "application/json" } },
				);
			if (!path.endsWith(`-${VERSION}.tar.gz`) || path.includes(".."))
				return new Response("not found", { status: 404 });
			return new Response(Bun.file(join(root, path.slice(1))));
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		stop: () => server.stop(true),
	};
}

async function openAdministration(page: Page, url: string): Promise<void> {
	await page.goto(`${url}?page=plugins`);
	await page
		.getByRole("table", { name: "Installierte Plugins" })
		.waitFor({ timeout: 15_000 });
}

async function isInstalled(h: Harness): Promise<boolean> {
	const rows = await h.query(
		"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'gallery'",
	);
	return rows.length === 1;
}

async function isMarkedActive(h: Harness, plugin: string): Promise<boolean> {
	const [publisher, name] = plugin.split("/");
	const [row] = await h.query(
		`SELECT active FROM core.plugins WHERE publisher = '${publisher}' AND name = '${name}'`,
	);
	return row?.active === true;
}

async function activations(h: Harness): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE operation = 'core.activatePlugin' AND result = 'succeeded' AND subject_plugin = '${PLUGIN}'`,
	);
	return Number(row?.n);
}

async function focusedName(page: Page): Promise<string> {
	return page.evaluate(() => {
		const element = document.activeElement;
		return element === null
			? ""
			: (element.getAttribute("aria-label") ?? element.textContent ?? "");
	});
}

/** A CSS selector for the region "Optionale Abhängigkeiten" alone, by the ID its heading carries. */
async function uniqueNoticeSelector(page: Page): Promise<string> {
	const id = await page
		.getByRole("heading", { name: "Optionale Abhängigkeiten" })
		.getAttribute("id");
	if (id === null) throw new Error("the heading of the region has no id");
	return `section[aria-labelledby="${id}"]`;
}

type AxeScope =
	| { readonly kind: "page" }
	| { readonly kind: "region"; readonly selector: string };

const WHOLE_PAGE: AxeScope = { kind: "page" };

/** axe WCAG 2.2 AA violations of the whole page or only inside one region (a CSS selector matching it alone). */
async function wcagViolations(page: Page, scope: AxeScope): Promise<unknown[]> {
	await page.evaluate(readFileSync(AXE_SOURCE, "utf8"));
	const context =
		scope.kind === "page"
			? "document"
			: JSON.stringify({ include: [[scope.selector]] });
	const violations: unknown = await page.evaluate(
		`axe.run(${context}, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
	if (!Array.isArray(violations))
		throw new Error(`axe returned ${JSON.stringify(violations)}`);
	return violations;
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
	await page.evaluate((value) => {
		if (value === "dark") document.documentElement.dataset.theme = "dark";
		else delete document.documentElement.dataset.theme;
	}, theme);
}

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
	return page.evaluate(
		() =>
			document.documentElement.scrollWidth >
			document.documentElement.clientWidth,
	);
}

/** Clicks "<plugin> deaktivieren" and waits until the row offers "aktivieren" again. */
async function deactivate(page: Page, plugin: string): Promise<void> {
	await page.getByRole("button", { name: `${plugin} deaktivieren` }).click();
	await page
		.getByRole("button", { name: `${plugin} aktivieren` })
		.waitFor({ timeout: 10_000 });
}

async function installFixture(h: Harness, sourceUrl: string): Promise<void> {
	const { page } = h;
	await page
		.getByRole("textbox", { name: "URL einer workbench-source.json" })
		.fill(sourceUrl);
	await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
	await page
		.getByRole("button", { name: `${PLUGIN} ${VERSION} installieren` })
		.click();
	await page
		.getByRole("button", { name: "Mit vollem Zugriff installieren" })
		.click();
	await h.proves(`${PLUGIN} is installed and not active`, async () => {
		expectEqual("installed", await isInstalled(h), true);
		expectEqual("active", await isMarkedActive(h, PLUGIN), false);
	});
}

const journey: Journey = {
	title: "Optionale Abhängigkeiten nach dem Aktivieren eines Plugins",
	session: "admin",
	async run(h) {
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		try {
			await openAdministration(page, state.URL);
			if (await isInstalled(h)) {
				h.observe(
					`${PLUGIN} was installed by an earlier viewport of this run; no second install`,
				);
			} else {
				await installFixture(h, source.url);
			}
			if (await isMarkedActive(h, PLUGIN)) {
				h.observe(`${PLUGIN} was left active; deactivated first`);
				await deactivate(page, PLUGIN);
			}
			await h.capture("before-activation");

			// 1. Activate the fixture by keyboard.
			const auditBefore = await activations(h);
			const button = page.getByRole("button", { name: `${PLUGIN} aktivieren` });
			await button.focus();
			const answer = page.waitForResponse((response) =>
				response.url().endsWith("/api/operations/core.activatePlugin"),
			);
			await page.keyboard.press("Enter");
			const body: unknown = await (await answer).json();
			const status = page.getByRole("status").filter({ hasText: ACTIVATED });
			const notice = status.getByRole("region", {
				name: "Optionale Abhängigkeiten",
			});
			await h.proves(
				`the status confirms the activation: "${ACTIVATED}"`,
				async () => {
					await status.waitFor({ timeout: 1000 });
				},
			);
			await h.proves(
				"the region 'Optionale Abhängigkeiten' sits inside the status, and no alert is shown",
				async () => {
					expectEqual("regions in the status", await notice.count(), 1);
					expectEqual(
						"alerts with text",
						await page.getByRole("alert").filter({ hasText: /\S/ }).count(),
						0,
					);
				},
			);
			await h.proves(
				"the region names the plugin and lists the five optional dependencies in ID order, each with range, marker 'optional' and its state",
				async () => {
					await notice
						.getByText(
							`${PLUGIN} nutzt diese Plugins, wenn sie aktiv sind, setzt sie aber nicht voraus.`,
						)
						.waitFor({ timeout: 1000 });
					const items = await notice.getByRole("listitem").allTextContents();
					expectEqual(
						"items",
						items,
						EXPECTED.map(
							({ plugin, range, text }) => `${plugin}${range}optional${text}`,
						),
					);
				},
			);
			await h.proves("the closing hint is shown once", async () => {
				expectEqual("hint", await notice.getByText(HINT).count(), 1);
			});
			await h.proves(
				`the focus stays on the row's button, now "${PLUGIN} deaktivieren"`,
				async () => {
					expectEqual(
						"focus",
						await focusedName(page),
						`${PLUGIN} deaktivieren`,
					);
				},
			);
			await h.proves(
				"the answer of core.activatePlugin lists optionalDependencies with plugin, range and state, sorted by ID",
				async () => {
					const optional =
						typeof body === "object" &&
						body !== null &&
						"optionalDependencies" in body
							? body.optionalDependencies
							: undefined;
					expectEqual(
						"optionalDependencies",
						optional,
						EXPECTED.map(({ plugin, range, state }) => ({
							plugin,
							range,
							state,
						})),
					);
				},
			);
			await h.proves(
				`core.plugins marks ${PLUGIN} active and the audit log has one more succeeded core.activatePlugin`,
				async () => {
					expectEqual("active", await isMarkedActive(h, PLUGIN), true);
					expectEqual("activations", await activations(h), auditBefore + 1);
				},
			);
			await h.proves("the row says 'Aktiv nach dem Neustart'", async () => {
				await page
					.getByRole("row", {
						name: /acme gallery 0\.1\.0 Aktiv nach dem Neustart/,
					})
					.waitFor({ timeout: 1000 });
			});
			await notice.scrollIntoViewIfNeeded();
			await h.capture("activated-light");
			const noticeScope: AxeScope = {
				kind: "region",
				selector: await uniqueNoticeSelector(page),
			};
			await h.proves(
				"light theme: no horizontal page overflow, no axe WCAG 2.2 AA violation inside the region",
				async () => {
					expectEqual("overflow", await hasHorizontalOverflow(page), false);
					expectEqual(
						"violations",
						await wcagViolations(page, noticeScope),
						[],
					);
				},
			);
			h.observe(
				`axe WCAG 2.2 AA on the whole page (light): ${JSON.stringify(await wcagViolations(page, WHOLE_PAGE))}`,
			);
			await setTheme(page, "dark");
			await h.capture("activated-dark");
			await h.proves(
				"dark theme (data-theme=dark): no axe WCAG 2.2 AA violation inside the region",
				async () => {
					expectEqual(
						"violations",
						await wcagViolations(page, noticeScope),
						[],
					);
				},
			);
			h.observe(
				`axe WCAG 2.2 AA on the whole page (dark): ${JSON.stringify(await wcagViolations(page, WHOLE_PAGE))}`,
			);
			await setTheme(page, "light");

			// 2. A plugin without optional dependencies: status without the region.
			await deactivate(page, WITHOUT_OPTIONAL);
			await page
				.getByRole("button", { name: `${WITHOUT_OPTIONAL} aktivieren` })
				.click();
			const plainStatus = page.getByRole("status").filter({
				hasText: ACTIVATED_AGAIN_WITHOUT_OPTIONAL,
			});
			await h.proves(
				`activating ${WITHOUT_OPTIONAL} (no optional dependencies) again says "${ACTIVATED_AGAIN_WITHOUT_OPTIONAL}" without a region 'Optionale Abhängigkeiten'`,
				async () => {
					await plainStatus.waitFor({ timeout: 1000 });
					expectEqual(
						"regions",
						await page
							.getByRole("region", { name: "Optionale Abhängigkeiten" })
							.count(),
						0,
					);
					expectEqual(
						"active",
						await isMarkedActive(h, WITHOUT_OPTIONAL),
						true,
					);
				},
			);
			await h.capture("activated-without-optional");

			// 3. Back to the start state for the next viewport.
			await deactivate(page, PLUGIN);
			await h.proves(`${PLUGIN} is no longer marked active`, async () => {
				expectEqual("active", await isMarkedActive(h, PLUGIN), false);
			});
		} finally {
			source.stop();
		}
	},
};

export default journey;
