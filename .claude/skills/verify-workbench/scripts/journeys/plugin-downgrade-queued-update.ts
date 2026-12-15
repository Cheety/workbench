/**
 * Downgrade to the version a queued, not yet started update replaces (#221): the downgrade takes back only the
 * update; no Snapshot is queued, no restart stays pending and the plugin's data since the Snapshot are kept. If an
 * earlier downgrade already queued a restore, that restore stays queued.
 *
 * Needs a fresh run (acme/notes not installed) and `build-notes-source.sh <run-id>` before. Runs at desktop only:
 * the cycle needs one Snapshot of 0.1.0 and cannot repeat per viewport; the other viewports record an observation
 * and no proof. Restarts the instance four times with `restart.sh` (same port).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const VERSIONS = ["0.1.0", "0.2.0"] as const;
const COMMAND = "Acme-Notiz anlegen";
const RESTORED = "plugin snapshot restored";
const TAKEN = "plugin snapshot taken";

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

/** The server log grows across restarts: compare counts before and after a start, never absolute ones. */
function logCount(serverLog: string, message: string): number {
	return readFileSync(serverLog, "utf8")
		.split("\n")
		.filter((line) => line.includes(`"message":"${message}"`)).length;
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

async function writeFirstNote(page: Page, text: string): Promise<void> {
	await page.getByRole("button", { name: "Notiz ohne Titel" }).first().click();
	await page.getByRole("textbox", { name: "Inhalt der Notiz" }).fill(text);
}

async function noteBodies(h: Harness): Promise<string[]> {
	const rows = await h.query(
		"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes ORDER BY created_at, id",
	);
	return rows.map((row) => String(row.body));
}

type Stored = {
	readonly version: unknown;
	readonly digest: unknown;
	readonly snapshot: unknown;
	readonly replaced: unknown;
};

async function stored(h: Harness): Promise<Stored> {
	const [row] = await h.query(
		`SELECT version, digest, snapshot_to_restore::text AS snapshot, replaced_version AS replaced
		FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'`,
	);
	if (row === undefined) throw new Error(`${PLUGIN} has no core.plugins row`);
	return {
		version: row.version,
		digest: row.digest,
		snapshot: row.snapshot,
		replaced: row.replaced,
	};
}

async function snapshotIds(h: Harness): Promise<string[]> {
	const rows = await h.query(
		`SELECT id::text AS id FROM core.plugin_snapshots WHERE plugin = '${PLUGIN}' AND version = '0.1.0' ORDER BY id`,
	);
	return rows.map((row) => String(row.id));
}

async function downgradeAudits(h: Harness): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE subject_plugin = '${PLUGIN}' AND result = 'succeeded' AND operation = 'core.downgradePlugin'`,
	);
	return Number(row?.n);
}

async function queueUpdate(page: Page): Promise<void> {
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
}

async function openDowngradeDialog(page: Page): Promise<void> {
	await page
		.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
		.click();
}

async function confirmDowngrade(page: Page): Promise<void> {
	await page
		.getByRole("button", { name: "Datenverlust hinnehmen und zurückrollen" })
		.click();
	await page
		.getByText(`${PLUGIN} ist von 0.2.0 auf 0.1.0 zurückgerollt.`, {
			exact: false,
		})
		.waitFor();
}

function row(page: Page, state: string) {
	return page.getByRole("row", {
		name: new RegExp(`acme notes 0\\.1\\.0 ${state}`),
	});
}

const journey: Journey = {
	title:
		"Zurückrollen auf die Version, die ein eingereihtes Update ersetzt: nur das Update zurücknehmen",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-downgrade-queued-update runs at desktop only: one Snapshot cycle per run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		const marker = crypto.randomUUID().slice(0, 8);
		const inSnapshot = `Stand im Snapshot ${marker}`;
		const afterSnapshot = `Stand nach dem Snapshot ${marker}`;
		const afterRestore = `Stand nach dem Zurückspielen ${marker}`;
		const secondNote = `Zweite Notiz nach dem Zurückspielen ${marker}`;
		try {
			await h.proves(`${PLUGIN} is not installed yet (fresh run)`, async () => {
				const rows = await h.query(
					"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
				);
				expectEqual("rows", rows.length, 0);
			});

			// 1. Install 0.1.0 and write the state that goes into the Snapshot.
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
			await row(page, "Aktiv nach dem Neustart").waitFor();
			restart(state.RUN_ID);
			await openNotesView(page, state.URL);
			await runCommand(page);
			await writeFirstNote(page, inSnapshot);
			await h.proves("0.1.0 stores the first note", async () => {
				expectEqual("bodies", await noteBodies(h), [inSnapshot]);
			});

			// 2. Update to 0.2.0; the start takes the Snapshot of 0.1.0. Change the note after it.
			source.offer(VERSIONS);
			await openAdministration(page, state.URL);
			await queueUpdate(page);
			const takenBefore = logCount(state.SERVER_LOG, TAKEN);
			restart(state.RUN_ID);
			await h.proves(
				"the start after the update took one Snapshot of 0.1.0",
				async () => {
					expectEqual(
						"log 'plugin snapshot taken'",
						logCount(state.SERVER_LOG, TAKEN) - takenBefore,
						1,
					);
					expectEqual("Snapshots of 0.1.0", (await snapshotIds(h)).length, 1);
				},
			);
			const [snapshotId] = await snapshotIds(h);
			await openNotesView(page, state.URL);
			await page.getByText("Version 0.2.0.").waitFor({ timeout: 15_000 });
			await writeFirstNote(page, afterSnapshot);
			await h.proves("0.2.0 changed the note after the Snapshot", async () => {
				expectEqual("bodies", await noteBodies(h), [afterSnapshot]);
			});
			await h.capture("running-0.2.0-after-snapshot");

			// 3. Case B: an earlier downgrade queues the restore; an update queued after it and taken back
			// leaves that restore queued.
			await openAdministration(page, state.URL);
			await openDowngradeDialog(page);
			await confirmDowngrade(page);
			await h.proves(
				"the first downgrade queues the Snapshot of 0.1.0",
				async () => {
					const now = await stored(h);
					expectEqual("version", now.version, "0.1.0");
					expectEqual("replaced", now.replaced, null);
					expectEqual("snapshot", now.snapshot, snapshotId);
				},
			);
			await h.capture("b-restore-queued");
			await queueUpdate(page);
			await h.proves(
				"B: an update queued after that downgrade replaces 0.1.0, the restore stays queued",
				async () => {
					const now = await stored(h);
					expectEqual("version", now.version, "0.2.0");
					expectEqual("replaced", now.replaced, "0.1.0");
					expectEqual("snapshot", now.snapshot, snapshotId);
				},
			);
			await h.capture("b-update-queued");
			await openDowngradeDialog(page);
			await h.capture("b-downgrade-dialog");
			await confirmDowngrade(page);
			await h.proves(
				"B: taking back the update keeps the earlier downgrade's Snapshot queued",
				async () => {
					const now = await stored(h);
					expectEqual("version", now.version, "0.1.0");
					expectEqual("replaced", now.replaced, null);
					expectEqual("snapshot", now.snapshot, snapshotId);
				},
			);
			await h.proves("B: the page says a restart is pending", async () => {
				await page
					.getByText("Ein Neustart steht aus", { exact: false })
					.first()
					.waitFor({ timeout: 1000 });
			});
			await h.capture("b-update-taken-back");
			const restoredBefore = logCount(state.SERVER_LOG, RESTORED);
			restart(state.RUN_ID);
			await h.proves(
				"B: the next start restores the queued Snapshot and its note",
				async () => {
					expectEqual(
						"log 'plugin snapshot restored'",
						logCount(state.SERVER_LOG, RESTORED) - restoredBefore,
						1,
					);
					expectEqual("bodies", await noteBodies(h), [inSnapshot]);
					const now = await stored(h);
					expectEqual("version", now.version, "0.1.0");
					expectEqual("snapshot", now.snapshot, null);
				},
			);

			// 4. Case A (#221): running 0.1.0 with the old Snapshot of 0.1.0 still kept; new data since.
			await openNotesView(page, state.URL);
			await page.getByText("Version 0.1.0.").waitFor({ timeout: 15_000 });
			await writeFirstNote(page, afterRestore);
			await h.proves(
				"A: the restored note takes new content after the restore",
				async () => {
					expectEqual("bodies", await noteBodies(h), [afterRestore]);
				},
			);
			await runCommand(page);
			// The new note goes on top only once the list has it; clicking earlier would open the restored one.
			await page
				.getByRole("list", { name: "Notizen dieses Workspace" })
				.getByRole("listitem")
				.nth(1)
				.waitFor({ timeout: 15_000 });
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await page
				.getByRole("textbox", { name: "Inhalt der Notiz" })
				.fill(secondNote);
			await h.proves(
				"A: data written after the restore, the old Snapshot of 0.1.0 still kept",
				async () => {
					const bodies = await noteBodies(h);
					expectEqual(
						"notes",
						[...bodies].sort(),
						[afterRestore, secondNote].sort(),
					);
					expectEqual("Snapshots of 0.1.0", await snapshotIds(h), [snapshotId]);
				},
			);
			await h.capture("a-data-since-snapshot");
			const digestOf010 = (await stored(h)).digest;
			await openAdministration(page, state.URL);
			await queueUpdate(page);
			await h.proves(
				"A (control): the queued update makes a restart pending",
				async () => {
					const now = await stored(h);
					expectEqual("version", now.version, "0.2.0");
					expectEqual("replaced", now.replaced, "0.1.0");
					expectEqual("snapshot", now.snapshot, null);
					await page
						.getByText("Ein Neustart steht aus", { exact: false })
						.first()
						.waitFor({ timeout: 1000 });
				},
			);
			await h.capture("a-update-queued");
			const auditsBefore = await downgradeAudits(h);
			await openDowngradeDialog(page);
			await h.capture("a-downgrade-dialog");
			await confirmDowngrade(page);
			await h.proves(
				"A: the downgrade takes back the update: 0.1.0 with its digest, no Snapshot queued",
				async () => {
					expectEqual("stored", await stored(h), {
						version: "0.1.0",
						digest: digestOf010,
						snapshot: null,
						replaced: null,
					});
				},
			);
			await h.proves(
				"A: no restart stays pending (page status, row Aktiv)",
				async () => {
					await page
						.getByText("Kein Neustart steht aus.")
						.waitFor({ timeout: 1000 });
					await row(page, "Aktiv").waitFor({ timeout: 1000 });
					expectEqual(
						"rows 'Aktiv nach dem Neustart'",
						await row(page, "Aktiv nach dem Neustart").count(),
						0,
					);
				},
			);
			await h.proves(
				"A: one more succeeded core.downgradePlugin audit entry",
				async () => {
					expectEqual("audits", (await downgradeAudits(h)) - auditsBefore, 1);
				},
			);
			const notice = await page
				.getByText(`${PLUGIN} ist von 0.2.0 auf 0.1.0 zurückgerollt.`, {
					exact: false,
				})
				.textContent();
			h.observe(
				`A: the shell's notice after the take-back reads ${JSON.stringify(notice)}; the dialog before it warned of data loss. Both speak of a Snapshot restore that does not happen (open decision in PR #225).`,
			);
			await h.capture("a-update-taken-back");
			await page.reload();
			await page
				.getByRole("table", { name: "Installierte Plugins" })
				.waitFor({ timeout: 15_000 });
			await h.proves(
				"A: after a reload the page still says no restart is pending",
				async () => {
					await page
						.getByText("Kein Neustart steht aus.")
						.waitFor({ timeout: 1000 });
				},
			);

			const restoredBeforeA = logCount(state.SERVER_LOG, RESTORED);
			const takenBeforeA = logCount(state.SERVER_LOG, TAKEN);
			restart(state.RUN_ID);
			await h.proves(
				"A: the next start restores no Snapshot and takes none",
				async () => {
					expectEqual(
						"log 'plugin snapshot restored'",
						logCount(state.SERVER_LOG, RESTORED) - restoredBeforeA,
						0,
					);
					expectEqual(
						"log 'plugin snapshot taken'",
						logCount(state.SERVER_LOG, TAKEN) - takenBeforeA,
						0,
					);
				},
			);
			await h.proves(
				"A: the data since the old Snapshot are kept",
				async () => {
					const bodies = await noteBodies(h);
					expectEqual(
						"notes",
						[...bodies].sort(),
						[afterRestore, secondNote].sort(),
					);
				},
			);
			await openNotesView(page, state.URL);
			await h.proves("A: the view shows 0.1.0 with both notes", async () => {
				await page.getByText("Version 0.1.0.").waitFor({ timeout: 1000 });
				expectEqual(
					"notes",
					await page
						.getByRole("list", { name: "Notizen dieses Workspace" })
						.getByRole("listitem")
						.count(),
					2,
				);
			});
			await page
				.getByRole("button", { name: "Notiz ohne Titel" })
				.first()
				.click();
			await h.proves(
				"A: the reopened notes show the kept content",
				async () => {
					const value = await page
						.getByRole("textbox", { name: "Inhalt der Notiz" })
						.inputValue();
					if (value !== afterRestore && value !== secondNote)
						throw new Error(`content ${JSON.stringify(value)}`);
				},
			);
			await h.capture("a-after-restart");
			await openAdministration(page, state.URL);
			await h.proves(
				"A: after the restart the row is 0.1.0 Aktiv, no restart pending",
				async () => {
					await row(page, "Aktiv").waitFor({ timeout: 1000 });
					await page
						.getByText("Kein Neustart steht aus.")
						.waitFor({ timeout: 1000 });
				},
			);
			await h.capture("a-plugins-after-restart");
		} finally {
			source.stop();
		}
	},
};

export default journey;
