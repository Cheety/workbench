/**
 * A version that never started gets no Snapshot under its label (#222, ADR-0084): `acme/notes` 0.1.0 runs, the
 * update to 0.2.0 takes the Snapshot of 0.1.0, 0.2.0 fails with `activation_failed`, and the update to 0.3.0
 * before any successful start of 0.2.0 takes no Snapshot. The downgrade list offers 0.1.0 only, and the
 * downgrade to 0.1.0 restores the note 0.1.0 wrote.
 *
 * Needs a fresh run (acme/notes not installed) and `NOTES_NEVER_STARTED=1 build-notes-source.sh <run-id>`
 * before. Runs at desktop only: one install-update-downgrade cycle per run; the other viewports record an
 * observation. Restarts the instance four times with `restart.sh` (same port).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const VERSIONS = ["0.1.0", "0.2.0", "0.3.0"] as const;
const COMMAND = "Acme-Notiz anlegen";
const LOAD_FAILED = "Konnte nicht geladen werden";

function offerOf(text: string): Record<string, unknown> & {
	readonly plugins: readonly unknown[];
} {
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

function restart(runId: string): void {
	const script = join(import.meta.dir, "..", "restart.sh");
	const result = spawnSync(script, [runId], { encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`restart.sh failed: ${result.stderr || result.stdout}`);
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

function logLines(serverLog: string, ...parts: readonly string[]): string[] {
	return readFileSync(serverLog, "utf8")
		.split("\n")
		.filter((line) => parts.every((part) => line.includes(part)));
}

function snapshotsTaken(serverLog: string): number {
	return logLines(serverLog, '"message":"plugin snapshot taken"').length;
}

function activationFailures(serverLog: string): number {
	return logLines(serverLog, '"activation_failed"', PLUGIN).length;
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null && key in value
		? Object.entries(value).find(([name]) => name === key)?.[1]
		: undefined;
}

/** `downgrades` of acme/notes in `core.listInstalledPlugins`, called in the signed-in session as the shell does. */
async function listedDowngrades(page: Page, url: string): Promise<unknown> {
	const session = await page.request.get(`${url}api/session`);
	const csrfToken = field(await session.json(), "csrfToken");
	if (typeof csrfToken !== "string")
		throw new Error("GET /api/session has no csrfToken");
	const response = await page.request.post(
		`${url}api/operations/core.listInstalledPlugins`,
		{ data: {}, headers: { "X-CSRF-Token": csrfToken } },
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

async function installedRow(h: Harness): Promise<Record<string, unknown>> {
	const [row] = await h.query(
		`SELECT version, digest, replaced_version, started_digest, snapshot_to_restore
		FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'`,
	);
	if (row === undefined) throw new Error(`${PLUGIN} is not installed`);
	return row;
}

async function snapshots(h: Harness): Promise<readonly unknown[]> {
	return h.query(
		`SELECT version, replaced_by_version, digest FROM core.plugin_snapshots
		WHERE plugin = '${PLUGIN}' ORDER BY id`,
	);
}

async function noteBodies(h: Harness): Promise<string[]> {
	const rows = await h.query(
		"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes ORDER BY created_at, id",
	);
	return rows.map((row) => String(row.body));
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

async function update(page: Page, url: string, to: string): Promise<void> {
	await openAdministration(page, url);
	await page.getByRole("button", { name: "Nach Updates suchen" }).click();
	await page
		.getByRole("button", { name: `${PLUGIN} auf ${to} aktualisieren` })
		.click();
	await page
		.getByRole("button", { name: "Mit vollem Zugriff aktualisieren" })
		.click();
	await page
		.getByText(`auf ${to} aktualisiert.`, { exact: false })
		.waitFor({ timeout: 15_000 });
}

const journey: Journey = {
	title:
		"Ein Update über eine Version, die nie startete, hält keinen Snapshot unter ihr fest",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-downgrade-never-started runs at desktop only: one install-update-downgrade cycle per run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		const marker = crypto.randomUUID().slice(0, 8);
		const written010 = `Stand von 0.1.0 ${marker}`;
		const written030 = `Stand von 0.3.0 ${marker}`;
		try {
			await h.proves(`${PLUGIN} is not installed yet (fresh run)`, async () => {
				const rows = await h.query(
					"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
				);
				expectEqual("rows", rows.length, 0);
			});

			// 1. 0.1.0 installed, activated and started; a note with content.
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
			restart(state.RUN_ID);
			const digest010 = String((await installedRow(h)).digest);
			await h.proves(
				"the start remembers 0.1.0 as started (started_digest = its digest)",
				async () => {
					const row = await installedRow(h);
					expectEqual("version", row.version, "0.1.0");
					expectEqual("started_digest", row.started_digest, digest010);
				},
			);
			await openNotesView(page, state.URL);
			await page.getByRole("button", { name: "Commands" }).click();
			await page
				.getByRole("combobox", { name: "Commands suchen" })
				.fill("Acme");
			await page.getByRole("option", { name: new RegExp(COMMAND) }).click();
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await page
				.getByRole("textbox", { name: "Inhalt der Notiz" })
				.fill(written010);
			await h.proves("0.1.0 runs and stored the note", async () => {
				await page.getByText("Version 0.1.0.").waitFor({ timeout: 1000 });
				expectEqual("bodies", await noteBodies(h), [written010]);
			});
			await h.capture("running-0.1.0");

			// 2. Update to 0.2.0: the start takes the Snapshot of 0.1.0, then 0.2.0 fails to activate.
			source.offer(VERSIONS.slice(0, 2));
			await update(page, state.URL, "0.2.0");
			const digest020 = String((await installedRow(h)).digest);
			restart(state.RUN_ID);
			await h.proves(
				"the start took one Snapshot, of 0.1.0 replaced by 0.2.0",
				async () => {
					expectEqual("snapshots", await snapshots(h), [
						{
							version: "0.1.0",
							replaced_by_version: "0.2.0",
							digest: digest010,
						},
					]);
					expectEqual(
						"log 'plugin snapshot taken'",
						snapshotsTaken(state.SERVER_LOG),
						1,
					);
				},
			);
			await h.proves(
				"0.2.0 failed with activation_failed and is not remembered as started",
				async () => {
					expectEqual(
						"activation_failed lines",
						activationFailures(state.SERVER_LOG) >= 1,
						true,
					);
					const row = await installedRow(h);
					expectEqual("version", row.version, "0.2.0");
					expectEqual("started_digest", row.started_digest, digest010);
				},
			);
			await openAdministration(page, state.URL);
			await h.proves(
				`the administration shows 0.2.0 "${LOAD_FAILED}"`,
				async () => {
					await page
						.getByRole("row", {
							name: new RegExp(`acme notes 0\\.2\\.0 .*${LOAD_FAILED}`),
						})
						.waitFor({ timeout: 1000 });
				},
			);
			await h.capture("failed-0.2.0");

			// 3. Update to 0.3.0 before 0.2.0 ever started: no Snapshot under 0.2.0.
			source.offer(VERSIONS);
			const takenBefore = snapshotsTaken(state.SERVER_LOG);
			await update(page, state.URL, "0.3.0");
			await h.proves(
				"the update to 0.3.0 keeps 0.2.0 as the replaced version until the start",
				async () => {
					const row = await installedRow(h);
					expectEqual("version", row.version, "0.3.0");
					expectEqual("replaced_version", row.replaced_version, "0.2.0");
				},
			);
			restart(state.RUN_ID);
			await h.proves(
				"the start took no Snapshot under 0.2.0 and logged no 'plugin snapshot taken'",
				async () => {
					expectEqual("snapshots", await snapshots(h), [
						{
							version: "0.1.0",
							replaced_by_version: "0.2.0",
							digest: digest010,
						},
					]);
					expectEqual(
						"log 'plugin snapshot taken' since the update",
						snapshotsTaken(state.SERVER_LOG) - takenBefore,
						0,
					);
				},
			);
			await h.proves(
				"0.3.0 started: replaced version cleared, started_digest is 0.3.0's",
				async () => {
					const row = await installedRow(h);
					expectEqual("replaced_version", row.replaced_version, null);
					expectEqual("started_digest", row.started_digest, row.digest);
					if (row.digest === digest020 || row.digest === digest010)
						throw new Error("0.3.0 has the digest of an older version");
				},
			);
			await openNotesView(page, state.URL);
			await h.proves("0.3.0 runs with the note of 0.1.0", async () => {
				await page.getByText("Version 0.3.0.").waitFor({ timeout: 1000 });
				expectEqual("bodies", await noteBodies(h), [written010]);
			});
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await page
				.getByRole("textbox", { name: "Inhalt der Notiz" })
				.fill(written030);
			await h.proves("0.3.0 stored the changed note", async () => {
				expectEqual("bodies", await noteBodies(h), [written030]);
			});

			// 4. The downgrade list offers 0.1.0 only.
			await openAdministration(page, state.URL);
			await h.proves(
				"the administration offers a downgrade to 0.1.0 and none to 0.2.0",
				async () => {
					await page
						.getByRole("row", { name: /acme notes 0\.3\.0 Aktiv/ })
						.waitFor({ timeout: 1000 });
					await page
						.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
						.waitFor({ timeout: 1000 });
					expectEqual(
						"buttons to 0.2.0",
						await page
							.getByRole("button", {
								name: `${PLUGIN} auf 0.2.0 zurückrollen`,
							})
							.count(),
						0,
					);
				},
			);
			await h.proves(
				"core.listInstalledPlugins lists downgrades [0.1.0]",
				async () => {
					expectEqual("downgrades", await listedDowngrades(page, state.URL), [
						"0.1.0",
					]);
				},
			);
			await h.capture("downgrade-list");
			// The list is one state of a run that cannot repeat per viewport: shown here at the other widths
			// and in dark mode (the ui-kit's way, `data-theme` on <html>), then back to desktop light.
			for (const [name, width, height] of [
				["mobile", 390, 844],
				["tablet", 768, 1024],
			] as const) {
				await page.setViewportSize({ width, height });
				await h.capture(`downgrade-list-${name}`);
			}
			await page.setViewportSize({ width: 1440, height: 900 });
			await page.evaluate(() =>
				document.documentElement.setAttribute("data-theme", "dark"),
			);
			await h.capture("downgrade-list-dark");
			await page.evaluate(() =>
				document.documentElement.removeAttribute("data-theme"),
			);

			// 5. The downgrade to 0.1.0 restores the note 0.1.0 wrote.
			await page
				.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
				.click();
			await h.capture("downgrade-dialog");
			await page
				.getByRole("button", {
					name: "Datenverlust hinnehmen und zurückrollen",
				})
				.click();
			await page
				.getByText(`${PLUGIN} ist von 0.3.0 auf 0.1.0 zurückgerollt.`, {
					exact: false,
				})
				.waitFor({ timeout: 15_000 });
			restart(state.RUN_ID);
			await h.proves(
				"the start restored the Snapshot of 0.1.0 and remembers 0.1.0 as started",
				async () => {
					expectEqual(
						"log 'plugin snapshot restored'",
						logLines(state.SERVER_LOG, '"message":"plugin snapshot restored"')
							.length,
						1,
					);
					const row = await installedRow(h);
					expectEqual("version", row.version, "0.1.0");
					expectEqual("snapshot_to_restore", row.snapshot_to_restore, null);
					expectEqual("started_digest", row.started_digest, digest010);
					expectEqual("bodies", await noteBodies(h), [written010]);
				},
			);
			await openNotesView(page, state.URL);
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await h.proves("the view shows 0.1.0 and its note", async () => {
				await page.getByText("Version 0.1.0.").waitFor({ timeout: 1000 });
				expectEqual(
					"textbox",
					await page
						.getByRole("textbox", { name: "Inhalt der Notiz" })
						.inputValue(),
					written010,
				);
			});
			await h.capture("restored-0.1.0");
			await h.proves(
				"no start logged 'started artifacts not remembered'",
				async () => {
					expectEqual(
						"lines",
						logLines(
							state.SERVER_LOG,
							'"message":"started artifacts not remembered"',
						).length,
						0,
					);
				},
			);
			await h.proves(
				"audit entries: install, two updates, downgrade",
				async () => {
					const rows = await h.query(
						`SELECT operation FROM core.audit_entries
						WHERE subject_plugin = '${PLUGIN}' AND result = 'succeeded'
						AND operation IN ('core.installPlugin','core.updatePlugin','core.downgradePlugin')
						ORDER BY occurred_at, id`,
					);
					expectEqual(
						"operations",
						rows.map((row) => row.operation),
						[
							"core.installPlugin",
							"core.updatePlugin",
							"core.updatePlugin",
							"core.downgradePlugin",
						],
					);
				},
			);
		} finally {
			source.stop();
		}
	},
};

export default journey;
