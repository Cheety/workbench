/**
 * A downgrade to a Snapshot whose artifact names a `workbench` range the instance no longer meets (ADR-0073,
 * ADR-0074): the instance takes the Snapshot of `acme/notes` 0.1.0 (range `~<W>`, W the checkout's Workbench
 * version) at Workbench W, is upgraded to the next minor version, and then offers no downgrade, also not in a tab opened before the upgrade (it re-lists on
 * reconnect). A confirmation dialog left open across the upgrade and `core.downgradePlugin` through the HTTP API
 * are refused with `core.plugin_incompatible_workbench`, the shell shows its notice, and nothing changes.
 *
 * Needs a fresh run and `build-notes-source.sh <run-id> "~$(bun -p 'require("./packages/core/package.json").version')"`
 * before. Runs at desktop only: the upgrade
 * cannot be undone inside one run; the other viewports record an observation. Restarts the instance with
 * `restart.sh` and upgrades it with `upgrade-instance.sh` (same port and database).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const VERSIONS = ["0.1.0", "0.2.0"] as const;
// Derived from the checkout, so the journey keeps working after a release raises the Workbench version.
const RUNNING_WORKBENCH = String(
	JSON.parse(
		readFileSync(
			join(import.meta.dir, "../../../../../packages/core/package.json"),
			"utf8",
		),
	).version,
);
const SNAPSHOT_RANGE = `~${RUNNING_WORKBENCH}`;
const UPGRADED_WORKBENCH = nextMinor(RUNNING_WORKBENCH);
const COMMAND = "Acme-Notiz anlegen";
const DOWNGRADE_BUTTON = `${PLUGIN} auf 0.1.0 zurückrollen`;
const REFUSAL =
	"Diese Version des Plugins passt nicht zur Version dieser Workbench.";

function nextMinor(version: string): string {
	const [major, minor] = version.split(".").map(Number);
	if (major === undefined || minor === undefined || Number.isNaN(minor))
		throw new Error(`not a Workbench version: ${version}`);
	return `${major}.${minor + 1}.0`;
}

type Offer = { readonly plugins: readonly unknown[] };

function offerOf(text: string): Offer & Record<string, unknown> {
	const parsed: unknown = JSON.parse(text);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("plugins" in parsed) ||
		!Array.isArray(parsed.plugins)
	)
		throw new Error("workbench-source.json has no plugins");
	return { ...parsed, plugins: parsed.plugins };
}

/** Serves the built source on 127.0.0.1; `offer(versions)` decides which versions workbench-source.json lists. */
function startSource(runDirectory: string) {
	const root = join(runDirectory, "notes-source");
	let offered: readonly string[] = [VERSIONS[0]];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			const base = `http://127.0.0.1:${server.port}/`;
			if (path === "/workbench-source.json") {
				const documents = offered.map((version) =>
					offerOf(
						readFileSync(
							join(root, version, "workbench-source.json"),
							"utf8",
						).replaceAll("http://127.0.0.1:9/", base),
					),
				);
				const [first] = documents;
				return Response.json({
					...first,
					plugins: documents.flatMap((document) => document.plugins),
				});
			}
			const version = VERSIONS.find((candidate) =>
				path.endsWith(`-${candidate}.tar.gz`),
			);
			if (version === undefined || path.includes(".."))
				return new Response("not found", { status: 404 });
			return new Response(Bun.file(join(root, version, path.slice(1))));
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		offer: (versions: readonly string[]) => {
			offered = versions;
		},
		stop: () => server.stop(true),
	};
}

function runScript(name: string, args: readonly string[]): void {
	const script = join(import.meta.dir, "..", name);
	const result = spawnSync(script, args, { encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`${name} failed: ${result.stderr || result.stdout}`);
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

function logLines(serverLog: string, text: string): string[] {
	return readFileSync(serverLog, "utf8")
		.split("\n")
		.filter((line) => line.includes(text));
}

/** The `workbench` range in artifact.json of the built artifact of `version`, or null. */
function builtRange(runDirectory: string, version: string): string | null {
	const file = join(
		runDirectory,
		"notes-source",
		version,
		`acme-notes-${version}.tar.gz`,
	);
	const result = spawnSync("tar", ["-xzOf", file, "artifact.json"], {
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(`tar: ${result.stderr}`);
	const parsed: unknown = JSON.parse(result.stdout);
	if (typeof parsed !== "object" || parsed === null)
		throw new Error("artifact.json is no object");
	return "workbench" in parsed && typeof parsed.workbench === "string"
		? parsed.workbench
		: null;
}

async function openAdministration(page: Page, url: string): Promise<void> {
	await page.goto(`${url}?page=plugins`);
	await page
		.getByRole("table", { name: "Installierte Plugins" })
		.waitFor({ timeout: 15_000 });
}

async function openNotesView(page: Page, url: string): Promise<void> {
	await page.goto(url);
	await page.getByRole("button", { name: "Acme-Notizen öffnen" }).click();
	await page
		.getByRole("list", { name: "Notizen dieses Workspace" })
		.or(page.getByText("Dieser Workspace hat noch keine Notizen."))
		.first()
		.waitFor({ timeout: 15_000 });
}

async function runCommand(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Commands" }).click();
	await page.getByRole("combobox", { name: "Commands suchen" }).fill("Acme");
	await page.getByRole("option", { name: new RegExp(COMMAND) }).click();
}

async function noteBodies(h: Harness): Promise<string[]> {
	const rows = await h.query(
		"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes ORDER BY created_at, id",
	);
	return rows.map((row) => String(row.body));
}

async function installedRow(h: Harness): Promise<unknown> {
	const [row] = await h.query(
		`SELECT version, active, snapshot_to_restore FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'`,
	);
	return row;
}

/** `downgrades` of acme/notes in `core.listInstalledPlugins`, called in the signed-in session as the shell does. */
async function listedDowngrades(page: Page, url: string): Promise<unknown> {
	const session = await page.request.get(`${url}api/session`);
	const body: unknown = await session.json();
	if (
		typeof body !== "object" ||
		body === null ||
		!("csrfToken" in body) ||
		typeof body.csrfToken !== "string"
	)
		throw new Error("GET /api/session has no csrfToken");
	const response = await page.request.post(
		`${url}api/operations/core.listInstalledPlugins`,
		{ data: {}, headers: { "X-CSRF-Token": body.csrfToken } },
	);
	const answer: unknown = await response.json();
	if (response.status() !== 200)
		throw new Error(`listInstalledPlugins: ${JSON.stringify(answer)}`);
	const listed = field(answer, "plugins");
	const notes = Array.isArray(listed)
		? listed.find((plugin) => field(plugin, "plugin") === PLUGIN)
		: undefined;
	if (notes === undefined) throw new Error(`${PLUGIN} is not listed`);
	const downgrades = field(notes, "downgrades");
	if (!Array.isArray(downgrades))
		throw new Error(`${PLUGIN} has no downgrades list`);
	return downgrades.map((downgrade) => field(downgrade, "version"));
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && key in value
		? Object.entries(value).find(([name]) => name === key)?.[1]
		: undefined;
}

/** `core.downgradePlugin` to 0.1.0 with the data loss acknowledged, in the signed-in session. */
async function downgradeThroughApi(
	page: Page,
	url: string,
): Promise<{ readonly status: number; readonly text: string }> {
	const session = await page.request.get(`${url}api/session`);
	const csrfToken = field(await session.json(), "csrfToken");
	if (typeof csrfToken !== "string")
		throw new Error("GET /api/session has no csrfToken");
	const response = await page.request.post(
		`${url}api/operations/core.downgradePlugin`,
		{
			data: { plugin: PLUGIN, version: "0.1.0", isDataLossAcknowledged: true },
			headers: { "X-CSRF-Token": csrfToken },
		},
	);
	return { status: response.status(), text: await response.text() };
}

async function succeededDowngrades(h: Harness): Promise<number> {
	const rows = await h.query(
		`SELECT 1 FROM core.audit_entries WHERE operation = 'core.downgradePlugin' AND subject_plugin = '${PLUGIN}' AND result = 'succeeded'`,
	);
	return rows.length;
}

const journey: Journey = {
	title:
		"Downgrade auf einen Snapshot, dessen workbench-Range die aktualisierte Instanz nicht erfüllt",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-downgrade-workbench-range runs at desktop only: the instance upgrade cannot be undone in one run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		const marker = crypto.randomUUID().slice(0, 8);
		const inSnapshot = `Stand im Snapshot ${marker}`;
		try {
			await h.proves(
				`${PLUGIN} is not installed yet and 0.1.0 names workbench ${SNAPSHOT_RANGE}, 0.2.0 none`,
				async () => {
					const rows = await h.query(
						"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
					);
					expectEqual("rows", rows.length, 0);
					expectEqual(
						"0.1.0 range",
						builtRange(state.RUN_DIR, "0.1.0"),
						SNAPSHOT_RANGE,
					);
					expectEqual("0.2.0 range", builtRange(state.RUN_DIR, "0.2.0"), null);
				},
			);

			// 1. Install 0.1.0 at the checkout's Workbench version (the range is met), activate, restart.
			await openAdministration(page, state.URL);
			await page
				.getByRole("textbox", { name: "URL einer workbench-source.json" })
				.fill(source.url);
			await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await page
				.getByRole("button", { name: `${PLUGIN} 0.1.0 installieren` })
				.click();
			await page
				.getByRole("button", { name: "Mit vollem Zugriff installieren" })
				.click();
			await page.getByRole("button", { name: `${PLUGIN} aktivieren` }).click();
			await page
				.getByRole("row", {
					name: /acme notes 0\.1\.0 Aktiv nach dem Neustart/,
				})
				.waitFor();
			runScript("restart.sh", [state.RUN_ID]);

			// 2. A note that goes into the Snapshot.
			await openNotesView(page, state.URL);
			await runCommand(page);
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			const body = page.getByRole("textbox", { name: "Inhalt der Notiz" });
			await body.fill(inSnapshot);
			await h.proves("the note is stored at 0.1.0", async () => {
				expectEqual("bodies", await noteBodies(h), [inSnapshot]);
			});

			// 3. Update to 0.2.0; the start takes the Snapshot of 0.1.0.
			source.offer(VERSIONS);
			await openAdministration(page, state.URL);
			await page.getByRole("button", { name: "Nach Updates suchen" }).click();
			await page
				.getByRole("button", { name: `${PLUGIN} auf 0.2.0 aktualisieren` })
				.click();
			await page
				.getByRole("button", { name: "Mit vollem Zugriff aktualisieren" })
				.click();
			await page
				.getByText(`${PLUGIN} ist von 0.1.0 auf 0.2.0 aktualisiert.`, {
					exact: false,
				})
				.waitFor();
			runScript("restart.sh", [state.RUN_ID]);
			await h.proves("the start took a Snapshot of 0.1.0", async () => {
				const [row] = await h.query(
					`SELECT version, replaced_by_version FROM core.plugin_snapshots WHERE plugin = '${PLUGIN}' ORDER BY id DESC LIMIT 1`,
				);
				expectEqual("snapshot", row, {
					version: "0.1.0",
					replaced_by_version: "0.2.0",
				});
			});

			// A second note after the Snapshot: a refused downgrade must leave it alone.
			await openNotesView(page, state.URL);
			await runCommand(page);
			await h.proves("two notes at 0.2.0", async () => {
				expectEqual("notes", (await noteBodies(h)).length, 2);
			});

			// 4. Control at the checkout's Workbench version: the range is met, so the downgrade is offered.
			const stale = await h.context.newPage();
			await openAdministration(stale, state.URL);
			await h.proves(
				`at Workbench ${RUNNING_WORKBENCH} the page offers "${DOWNGRADE_BUTTON}" and the API lists 0.1.0`,
				async () => {
					await stale
						.getByRole("button", { name: DOWNGRADE_BUTTON })
						.waitFor({ timeout: 1000 });
					expectEqual("downgrades", await listedDowngrades(stale, state.URL), [
						"0.1.0",
					]);
				},
			);
			await h.captureTab(stale, "offered-before-upgrade");
			// The admin opens the confirmation before the upgrade and confirms it only afterwards.
			await stale.getByRole("button", { name: DOWNGRADE_BUTTON }).click();
			await stale
				.getByRole("button", {
					name: "Datenverlust hinnehmen und zurückrollen",
				})
				.waitFor();
			await h.captureTab(stale, "dialog-open-before-upgrade");

			// 5. The operator upgrades the Workbench; this tab keeps the old offer.
			runScript("upgrade-instance.sh", [state.RUN_ID, UPGRADED_WORKBENCH]);
			await h.proves(
				`after the upgrade ${PLUGIN} 0.2.0 still loads (no load failure)`,
				async () => {
					expectEqual(
						"incompatible_workbench in the log",
						logLines(state.SERVER_LOG, "incompatible_workbench").length,
						0,
					);
					await openNotesView(page, state.URL);
					await page.getByText("Version 0.2.0.").waitFor({ timeout: 1000 });
				},
			);

			// 6. A fresh page at the upgraded Workbench offers no downgrade to 0.1.0.
			await openAdministration(page, state.URL);
			await h.proves(
				`at Workbench ${UPGRADED_WORKBENCH} the page offers no downgrade of ${PLUGIN} and the API lists none`,
				async () => {
					await page
						.getByRole("row", { name: /acme notes 0\.2\.0 Aktiv/ })
						.waitFor({ timeout: 1000 });
					expectEqual(
						"downgrade buttons",
						await page.getByRole("button", { name: /zurückrollen/ }).count(),
						0,
					);
					expectEqual(
						"downgrades",
						await listedDowngrades(page, state.URL),
						[],
					);
				},
			);
			await h.capture("not-offered-after-upgrade");

			// 7. The dialog left open across the upgrade: confirming it is refused, and the shell says why.
			await stale.bringToFront();
			const answer = stale.waitForResponse((response) =>
				response.url().endsWith("/api/operations/core.downgradePlugin"),
			);
			await stale
				.getByRole("button", {
					name: "Datenverlust hinnehmen und zurückrollen",
				})
				.click();
			const response = await answer;
			const answerText = await response.text();
			await h.proves(
				"confirming the dialog opened before the upgrade gets 422 core.plugin_incompatible_workbench",
				async () => {
					expectEqual("status", response.status(), 422);
					if (!answerText.includes("core.plugin_incompatible_workbench"))
						throw new Error(`answer ${answerText}`);
				},
			);
			await h.proves(
				`the page's status shows "${REFUSAL}", no alert`,
				async () => {
					await stale
						.getByRole("status")
						.filter({ hasText: REFUSAL })
						.first()
						.waitFor({ timeout: 1000 });
					expectEqual(
						"alerts with the notice",
						await stale.getByRole("alert").filter({ hasText: REFUSAL }).count(),
						0,
					);
				},
			);
			await h.captureTab(stale, "dialog-refused");

			// The same tab re-lists on reconnect and then offers the downgrade nowhere. The refusal is also driven
			// through the HTTP API in the signed-in session, the path an operator's client takes.
			await h.proves(
				"the tab opened before the upgrade drops the offer after its WebSocket reconnects",
				async () => {
					await stale
						.getByRole("row", { name: /acme notes 0\.2\.0 Aktiv/ })
						.waitFor({ timeout: 1000 });
					expectEqual(
						"downgrade buttons",
						await stale.getByRole("button", { name: /zurückrollen/ }).count(),
						0,
					);
				},
			);
			await h.captureTab(stale, "stale-tab-relisted");
			const refusal = await downgradeThroughApi(stale, state.URL);
			await h.proves(
				"core.downgradePlugin to 0.1.0 answers 422 core.plugin_incompatible_workbench naming the range and the version",
				async () => {
					expectEqual("status", refusal.status, 422);
					for (const part of [
						"core.plugin_incompatible_workbench",
						`needs a workbench in a version matching ${SNAPSHOT_RANGE}, but this instance is ${UPGRADED_WORKBENCH}`,
					])
						if (!refusal.text.includes(part))
							throw new Error(`no ${part} in ${refusal.text}`);
				},
			);
			h.observe(`core.downgradePlugin answer: ${refusal.text}`);
			await h.proves(
				"nothing changed: core.plugins 0.2.0 with no queued Snapshot, no succeeded downgrade audit entry",
				async () => {
					expectEqual("core.plugins", await installedRow(h), {
						version: "0.2.0",
						active: true,
						snapshot_to_restore: null,
					});
					expectEqual("audit", await succeededDowngrades(h), 0);
				},
			);
			await openAdministration(stale, state.URL);
			await h.proves(
				"the page reports no pending restart after the refusal",
				async () => {
					await stale
						.getByText("Kein Neustart steht aus.")
						.waitFor({ timeout: 1000 });
				},
			);
			await h.captureTab(stale, "after-refusal");

			// 8. The next start restores nothing; 0.2.0 runs with both notes.
			runScript("restart.sh", [state.RUN_ID]);
			await h.proves(
				"the next start restores no Snapshot and keeps both notes",
				async () => {
					expectEqual(
						"log 'plugin snapshot restored'",
						logLines(state.SERVER_LOG, '"message":"plugin snapshot restored"')
							.length,
						0,
					);
					expectEqual("notes", (await noteBodies(h)).length, 2);
				},
			);
			await openNotesView(page, state.URL);
			await h.proves("the shell shows 0.2.0 with two notes", async () => {
				await page.getByText("Version 0.2.0.").waitFor({ timeout: 1000 });
				expectEqual(
					"listed notes",
					await page
						.getByRole("list", { name: "Notizen dieses Workspace" })
						.getByRole("listitem")
						.count(),
					2,
				);
			});
			await h.capture("after-restart");
		} finally {
			source.stop();
		}
	},
};

export default journey;
