/**
 * Install, update and downgrade a plugin from a real local source, with a browser tab that holds a
 * Kollaborations-Dokument open across the downgrade (ADR-0073, ADR-0081).
 *
 * Needs a fresh run (acme/notes not installed) and `build-notes-source.sh <run-id>` before. Runs at desktop only:
 * a downgrade cycle consumes the run's Snapshot, so it cannot repeat per viewport; the other viewports record an
 * observation and no proof. Restarts the instance three times with `restart.sh` (same port).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const VERSIONS = ["0.1.0", "0.2.0"] as const;
const SHORTCUT_IN_SNAPSHOT = "Alt+Shift+K";
const SHORTCUT_AFTER_SNAPSHOT = "Alt+Shift+J";
const RECONNECT_TIMEOUT_MS = 90_000;
const COMMAND = "Acme-Notiz anlegen";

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

function logMessages(serverLog: string, message: string): string[] {
	return readFileSync(serverLog, "utf8")
		.split("\n")
		.filter((line) => line.includes(`"message":"${message}"`));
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

async function recordShortcut(page: Page, keys: string): Promise<void> {
	await page.getByRole("button", { name: "Tastenkürzel", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Tastenkürzel" });
	await dialog
		.getByRole("button", { name: `Tastenkürzel von ${COMMAND} ändern` })
		.click();
	await page.keyboard.press(keys);
	await dialog.getByText("Das Tastenkürzel ist gespeichert.").waitFor();
	await dialog.getByRole("button", { name: "Schließen" }).click();
}

async function personalShortcut(h: Harness): Promise<string | null> {
	const [row] = await h.query(
		`SELECT shortcut FROM core.shortcuts
		WHERE actor_kind = 'user' AND actor_id = '${h.state.ADMIN_ID}' AND command = '${PLUGIN}.createNote'`,
	);
	return typeof row?.shortcut === "string" ? row.shortcut : null;
}

async function noteBodies(h: Harness): Promise<string[]> {
	const rows = await h.query(
		"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes ORDER BY created_at, id",
	);
	return rows.map((row) => String(row.body));
}

async function documentIds(h: Harness): Promise<string[]> {
	const rows = await h.query(
		`SELECT document_id::text AS id FROM core.collab_documents WHERE plugin = '${PLUGIN}' ORDER BY document_id`,
	);
	return rows.map((row) => String(row.id));
}

const journey: Journey = {
	title:
		"Plugin aus einer Quelle aktualisieren und zurückrollen, Dokument im offenen Tab",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-downgrade runs at desktop only: one install-update-downgrade cycle per run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		const marker = crypto.randomUUID().slice(0, 8);
		const inSnapshot = `Stand im Snapshot ${marker}`;
		const afterSnapshot = `Stand nach dem Snapshot ${marker}`;
		const typedAfterRestore = ` weiter ${marker}`;
		try {
			await h.proves(`${PLUGIN} is not installed yet (fresh run)`, async () => {
				const rows = await h.query(
					"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
				);
				expectEqual("rows", rows.length, 0);
			});

			// 1. Add the source, install 0.1.0, activate, restart.
			await openAdministration(page, state.URL);
			await page
				.getByRole("textbox", { name: "URL einer workbench-source.json" })
				.fill(source.url);
			await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await page
				.getByRole("button", { name: `${PLUGIN} 0.1.0 installieren` })
				.click();
			await h.capture("install-dialog");
			await page
				.getByRole("button", { name: "Mit vollem Zugriff installieren" })
				.click();
			await page.getByRole("button", { name: `${PLUGIN} aktivieren` }).click();
			await h.proves(
				"installed 0.1.0 is active after the restart",
				async () => {
					await page
						.getByRole("row", {
							name: /acme notes 0\.1\.0 Aktiv nach dem Neustart/,
						})
						.waitFor({ timeout: 1000 });
				},
			);
			restart(state.RUN_ID);

			// 2. State that goes into the Snapshot: a note with content, a personal shortcut.
			await openNotesView(page, state.URL);
			await runCommand(page);
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			const body = page.getByRole("textbox", { name: "Inhalt der Notiz" });
			await body.fill(inSnapshot);
			await h.proves(
				"the note's content is stored before the update",
				async () => {
					expectEqual("bodies", await noteBodies(h), [inSnapshot]);
				},
			);
			await recordShortcut(page, SHORTCUT_IN_SNAPSHOT);
			await h.proves(
				`personal shortcut ${SHORTCUT_IN_SNAPSHOT} is stored`,
				async () => {
					expectEqual(
						"shortcut",
						await personalShortcut(h),
						SHORTCUT_IN_SNAPSHOT,
					);
				},
			);
			await h.capture("state-in-snapshot");

			// 3. Update to 0.2.0 through the shell; the restart takes a Snapshot in format 2.
			source.offer(VERSIONS);
			await openAdministration(page, state.URL);
			await page.getByRole("button", { name: "Nach Updates suchen" }).click();
			await page
				.getByRole("button", { name: `${PLUGIN} auf 0.2.0 aktualisieren` })
				.click();
			await h.capture("update-dialog");
			await page
				.getByRole("button", { name: "Mit vollem Zugriff aktualisieren" })
				.click();
			await page
				.getByText(`${PLUGIN} ist von 0.1.0 auf 0.2.0 aktualisiert.`, {
					exact: false,
				})
				.waitFor();
			restart(state.RUN_ID);
			await h.proves(
				"the start took a Snapshot of 0.1.0 in format 2",
				async () => {
					const [row] = await h.query(
						`SELECT version, replaced_by_version, format FROM core.plugin_snapshots WHERE plugin = '${PLUGIN}' ORDER BY id DESC LIMIT 1`,
					);
					expectEqual("snapshot", row, {
						version: "0.1.0",
						replaced_by_version: "0.2.0",
						format: 2,
					});
					expectEqual(
						"log 'plugin snapshot taken'",
						logMessages(state.SERVER_LOG, "plugin snapshot taken").length,
						1,
					);
				},
			);
			await h.proves(
				"the Snapshot holds the document, its updates and the shortcut",
				async () => {
					const rows = await h.query(
						`SELECT relation, count(*)::int AS n FROM core.plugin_snapshot_rows r
					JOIN core.plugin_snapshots s ON s.id = r.snapshot_id
					WHERE s.plugin = '${PLUGIN}' AND relation LIKE 'core.%' GROUP BY relation ORDER BY relation`,
					);
					const counts = Object.fromEntries(
						rows.map((row) => [row.relation, row.n]),
					);
					for (const relation of [
						"core.collab_documents",
						"core.collab_updates",
						"core.shortcuts",
					])
						if (!(Number(counts[relation]) >= 1))
							throw new Error(
								`no ${relation} rows in ${JSON.stringify(counts)}`,
							);
				},
			);

			// 4. Changes after the Snapshot, with the note held open in this tab.
			await openNotesView(page, state.URL);
			await h.proves("0.2.0 runs after the update", async () => {
				await page.getByText("Version 0.2.0.").waitFor({ timeout: 1000 });
			});
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await body.fill(afterSnapshot);
			await runCommand(page);
			await recordShortcut(page, SHORTCUT_AFTER_SNAPSHOT);
			await h.proves(
				"after the Snapshot: changed content, a second note, another shortcut",
				async () => {
					const bodies = await noteBodies(h);
					expectEqual("notes", bodies.length, 2);
					if (!bodies.includes(afterSnapshot))
						throw new Error(
							`no body ${afterSnapshot} in ${JSON.stringify(bodies)}`,
						);
					expectEqual(
						"shortcut",
						await personalShortcut(h),
						SHORTCUT_AFTER_SNAPSHOT,
					);
				},
			);
			const documentsBefore = await documentIds(h);
			await h.capture("state-after-snapshot");

			// 5. Downgrade in a second tab; this tab keeps the note open.
			const admin = await h.context.newPage();
			await openAdministration(admin, state.URL);
			await admin
				.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
				.click();
			await h.captureTab(admin, "downgrade-dialog");
			await admin
				.getByRole("button", {
					name: "Datenverlust hinnehmen und zurückrollen",
				})
				.click();
			await h.proves(
				"the shell reports the downgrade and a pending restart",
				async () => {
					await admin
						.getByText(`${PLUGIN} ist von 0.2.0 auf 0.1.0 zurückgerollt.`, {
							exact: false,
						})
						.waitFor({ timeout: 1000 });
				},
			);
			await h.captureTab(admin, "downgraded");
			restart(state.RUN_ID);
			await h.proves(
				"the start restored the Snapshot without the format-1 warning",
				async () => {
					expectEqual(
						"log 'plugin snapshot restored'",
						logMessages(state.SERVER_LOG, "plugin snapshot restored").length,
						1,
					);
					expectEqual(
						"format-1 warning",
						logMessages(
							state.SERVER_LOG,
							"plugin snapshot restored without documents, shortcuts, override approvals and event deliveries",
						).length,
						0,
					);
				},
			);

			// 6. The tab that held the note open: on reconnect the shell sees another chunk of the plugin and
			// reloads itself (shell.tsx, useReloadOnOtherPlugins); the old state must not come back.
			await page.bringToFront();
			await page
				.getByText("Version 0.1.0.")
				.waitFor({ timeout: RECONNECT_TIMEOUT_MS });
			h.observe(
				"the tab that held the note open reloaded itself after its WebSocket reconnected (the plugin's chunk changed with the downgrade) and shows 0.1.0",
			);
			await h.proves(
				"after the open tab reconnected, the note holds only the Snapshot's content",
				async () => {
					expectEqual("bodies", await noteBodies(h), [inSnapshot]);
				},
			);
			await h.proves(
				"the open tab lists only the note from the Snapshot",
				async () => {
					expectEqual(
						"notes",
						await page
							.getByRole("list", { name: "Notizen dieses Workspace" })
							.getByRole("listitem")
							.count(),
						1,
					);
				},
			);
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await h.proves(
				"the open tab shows the content of the Snapshot",
				async () => {
					expectEqual("textbox", await body.inputValue(), inSnapshot);
				},
			);
			await h.capture("open-tab-after-restore");
			await body.press("End");
			await body.pressSequentially(typedAfterRestore);
			await h.proves(
				"an edit in the open tab builds on the Snapshot, the old state stays gone",
				async () => {
					expectEqual("bodies", await noteBodies(h), [
						inSnapshot + typedAfterRestore,
					]);
				},
			);
			await h.proves("the restored document has a new documentId", async () => {
				const after = await documentIds(h);
				expectEqual("documents", after.length, 1);
				if (documentsBefore.includes(after[0] ?? ""))
					throw new Error(
						`document_id ${after[0]} was there before the restore`,
					);
			});
			await h.proves(
				`the personal shortcut is back at ${SHORTCUT_IN_SNAPSHOT}`,
				async () => {
					expectEqual(
						"shortcut",
						await personalShortcut(h),
						SHORTCUT_IN_SNAPSHOT,
					);
				},
			);

			// 7. A reload shows the edit made on the restored document.
			await openNotesView(page, state.URL);
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await h.proves(
				"the reopened note shows the restored content",
				async () => {
					expectEqual(
						"textbox",
						await body.inputValue(),
						inSnapshot + typedAfterRestore,
					);
				},
			);
			await page
				.getByRole("button", { name: "Tastenkürzel", exact: true })
				.click();
			await h.proves(
				`the shortcut dialog shows ${SHORTCUT_IN_SNAPSHOT}`,
				async () => {
					const entry = page
						.getByRole("dialog", { name: "Tastenkürzel" })
						.getByRole("listitem")
						.filter({ hasText: COMMAND });
					const text = (await entry.textContent({ timeout: 1000 })) ?? "";
					if (
						!text.includes(SHORTCUT_IN_SNAPSHOT) ||
						!text.includes("dein eigenes")
					)
						throw new Error(`entry reads ${JSON.stringify(text)}`);
				},
			);
			await h.capture("after-reload");
			await h.proves(
				"audit entries for install, update and downgrade",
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
						["core.installPlugin", "core.updatePlugin", "core.downgradePlugin"],
					);
				},
			);
		} finally {
			source.stop();
		}
	},
};

export default journey;
