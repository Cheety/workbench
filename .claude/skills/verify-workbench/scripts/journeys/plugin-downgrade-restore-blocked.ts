/**
 * A downgrade whose Snapshot the next start could not restore is refused when the admin confirms it (#223): with a
 * view of another plugin (`beta/digest`) on the schema of `acme/notes`, "zurückrollen" answers 409
 * `core.plugin_snapshot_restore_blocked`, the page's status says why, nothing is queued, and the next start runs.
 * Taking back a queued update queues no restore and stays allowed with the view. Once the admin uninstalls
 * `beta/digest` with its data, the same downgrade goes through and the next start restores the Snapshot.
 *
 * Needs a fresh run (acme/notes not installed), `build-notes-source.sh <run-id>` and `build-digest-source.sh <run-id>`
 * before. The first viewport builds the state (a first update, downgrade and restore, so a Snapshot of 0.1.0 is kept;
 * `beta/digest` with its view; a take-back of a queued update; an update with a new Snapshot); every viewport proves
 * the refusal, which changes nothing; desktop, which drive.ts runs last, then restarts and removes the obstacle.
 * Restarts the instance with `restart.sh` (same port).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const DIGEST = "beta/digest";
const VIEW = "plugin_beta__digest.note_titles";
const NOTES_VERSIONS = ["0.1.0", "0.2.0"] as const;
const COMMAND = "Acme-Notiz anlegen";
const RESTORED = "plugin snapshot restored";
const TAKEN = "plugin snapshot taken";
const STARTED = "instance started";
const START_FAILED = "instance failed to start";
const BLOCKED = "core.plugin_snapshot_restore_blocked";
const REFUSAL =
	"Objekte außerhalb des Schemas dieses Plugins hängen davon ab, oder eine Core-Tabelle hat eine Pflichtspalte, für die der Snapshot keinen Wert hält; er lässt sich nicht zurückspielen.";
const DOWNGRADE_PATH = "/api/operations/core.downgradePlugin";
const FIRST_DRAFT = "Erste Fassung vor dem ersten Snapshot";
const IN_SNAPSHOT = "Stand im Snapshot vor dem blockierten Zurückrollen";
const AFTER_SNAPSHOT =
	"Stand nach dem Snapshot vor dem blockierten Zurückrollen";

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

/** Serves a built source on 127.0.0.1; `offer(versions)` decides which versions workbench-source.json lists. */
function startSource(root: string, versions: readonly string[]) {
	let offered: readonly string[] = [versions[0] ?? ""];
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
			const version = versions.find((candidate) =>
				path.endsWith(`-${candidate}.tar.gz`),
			);
			if (version === undefined || path.includes(".."))
				return new Response("not found", { status: 404 });
			return new Response(Bun.file(join(root, version, path.slice(1))));
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		offer: (next: readonly string[]) => {
			offered = next;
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
	readonly snapshot: unknown;
	readonly replaced: unknown;
};

async function stored(h: Harness): Promise<Stored | undefined> {
	const [row] = await h.query(
		`SELECT version, snapshot_to_restore::text AS snapshot, replaced_version AS replaced
		FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'`,
	);
	if (row === undefined) return undefined;
	return {
		version: row.version,
		snapshot: row.snapshot,
		replaced: row.replaced,
	};
}

async function snapshotCount(h: Harness): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.plugin_snapshots WHERE plugin = '${PLUGIN}' AND version = '0.1.0'`,
	);
	return Number(row?.n);
}

async function hasView(h: Harness): Promise<boolean> {
	const rows = await h.query(
		"SELECT 1 FROM pg_views WHERE schemaname = 'plugin_beta__digest' AND viewname = 'note_titles'",
	);
	return rows.length === 1;
}

async function downgradeAudits(h: Harness): Promise<Record<string, number>> {
	const rows = await h.query(
		`SELECT result, count(*)::int AS n FROM core.audit_entries
		WHERE subject_plugin = '${PLUGIN}' AND operation = 'core.downgradePlugin' GROUP BY result`,
	);
	return Object.fromEntries(
		rows.map((row) => [String(row.result), Number(row.n)]),
	);
}

async function addSource(page: Page, url: string): Promise<void> {
	await page
		.getByRole("textbox", { name: "URL einer workbench-source.json" })
		.fill(url);
	await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
}

async function installAndActivate(
	page: Page,
	plugin: string,
	version: string,
): Promise<void> {
	await page
		.getByRole("button", { name: `${plugin} ${version} installieren` })
		.click();
	await page
		.getByRole("button", { name: "Mit vollem Zugriff installieren" })
		.click();
	await page.getByRole("button", { name: `${plugin} aktivieren` }).click();
	const [publisher, name] = plugin.split("/");
	await page
		.getByRole("row", {
			name: new RegExp(
				`${publisher} ${name} ${version.replaceAll(".", "\\.")} Aktiv nach dem Neustart`,
			),
		})
		.waitFor();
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

/** Opens the dialog, confirms it and returns the answer of `core.downgradePlugin`. */
async function confirmDowngrade(
	page: Page,
): Promise<{ status: number; text: string }> {
	await page
		.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
		.click();
	const answer = page.waitForResponse((response) =>
		response.url().endsWith(DOWNGRADE_PATH),
	);
	await page
		.getByRole("button", { name: "Datenverlust hinnehmen und zurückrollen" })
		.click();
	const response = await answer;
	return { status: response.status(), text: await response.text() };
}

/** First viewport only: install both plugins, take back a queued update with the view in place, take the Snapshot to refuse. */
async function buildState(h: Harness): Promise<void> {
	const { page, state } = h;
	const notes = startSource(
		join(state.RUN_DIR, "notes-source"),
		NOTES_VERSIONS,
	);
	const digest = startSource(join(state.RUN_DIR, "digest-source"), ["0.1.0"]);
	try {
		// 1. Install 0.1.0 and run one update/downgrade cycle, so a Snapshot of 0.1.0 is kept while 0.1.0 runs:
		// only then can a queued update be taken back.
		await openAdministration(page, state.URL);
		await addSource(page, notes.url);
		await installAndActivate(page, PLUGIN, "0.1.0");
		restart(state.RUN_ID);
		await openNotesView(page, state.URL);
		await page.getByRole("button", { name: "Commands" }).click();
		await page.getByRole("combobox", { name: "Commands suchen" }).fill("Acme");
		await page.getByRole("option", { name: new RegExp(COMMAND) }).click();
		await writeFirstNote(page, FIRST_DRAFT);
		notes.offer(NOTES_VERSIONS);
		await openAdministration(page, state.URL);
		await queueUpdate(page);
		restart(state.RUN_ID);
		await openAdministration(page, state.URL);
		const firstDowngrade = await confirmDowngrade(page);
		await h.proves(
			"control: without a dependent view the downgrade is accepted",
			async () => {
				expectEqual("status", firstDowngrade.status, 200);
			},
		);
		const restoredBeforeFirst = logCount(state.SERVER_LOG, RESTORED);
		restart(state.RUN_ID);
		await h.proves(
			"control: the next start restores the first Snapshot; 0.1.0 runs, one Snapshot of 0.1.0 kept",
			async () => {
				expectEqual(
					"restored",
					logCount(state.SERVER_LOG, RESTORED) - restoredBeforeFirst,
					1,
				);
				expectEqual("stored", await stored(h), {
					version: "0.1.0",
					snapshot: null,
					replaced: null,
				});
				expectEqual("Snapshots of 0.1.0", await snapshotCount(h), 1);
			},
		);
		await openNotesView(page, state.URL);
		await page.getByText("Version 0.1.0.").waitFor({ timeout: 15_000 });
		await writeFirstNote(page, IN_SNAPSHOT);
		await h.proves(
			"0.1.0 stores the note that goes into the next Snapshot",
			async () => {
				expectEqual("bodies", await noteBodies(h), [IN_SNAPSHOT]);
			},
		);

		// 2. Another plugin's view on the schema of acme/notes.
		await openAdministration(page, state.URL);
		await addSource(page, digest.url);
		await installAndActivate(page, DIGEST, "0.1.0");
		restart(state.RUN_ID);
		await h.proves(
			`${DIGEST}'s migration created the view ${VIEW} over plugin_acme__notes.notes`,
			async () => {
				expectEqual("view exists", await hasView(h), true);
				const rows = await h.query(
					`SELECT DISTINCT source_ns.nspname AS schema
					FROM pg_depend d
					JOIN pg_rewrite r ON r.oid = d.objid
					JOIN pg_class v ON v.oid = r.ev_class
					JOIN pg_namespace view_ns ON view_ns.oid = v.relnamespace
					JOIN pg_class source ON source.oid = d.refobjid
					JOIN pg_namespace source_ns ON source_ns.oid = source.relnamespace
					WHERE view_ns.nspname = 'plugin_beta__digest' AND v.relname = 'note_titles'
						AND source_ns.nspname <> 'plugin_beta__digest'`,
				);
				expectEqual(
					"schemas the view reads",
					rows.map((row) => row.schema),
					["plugin_acme__notes"],
				);
			},
		);
		await h.capture("digest-installed");

		// 3. Taking back a queued update queues no restore, so the view does not stand in its way.
		await openAdministration(page, state.URL);
		await queueUpdate(page);
		const takeBack = await confirmDowngrade(page);
		await h.proves(
			"with the view in place, taking back the queued update is allowed (200) and queues no restore",
			async () => {
				expectEqual("status", takeBack.status, 200);
				expectEqual("stored", await stored(h), {
					version: "0.1.0",
					snapshot: null,
					replaced: null,
				});
				await page
					.getByText("Kein Neustart steht aus.")
					.waitFor({ timeout: 1000 });
			},
		);
		await h.capture("update-taken-back-with-view");

		// 4. The update that takes the Snapshot the refused downgrade would restore.
		await queueUpdate(page);
		const takenBefore = logCount(state.SERVER_LOG, TAKEN);
		restart(state.RUN_ID);
		await h.proves(
			"the start after the update took a second Snapshot of 0.1.0",
			async () => {
				expectEqual(
					"log 'plugin snapshot taken'",
					logCount(state.SERVER_LOG, TAKEN) - takenBefore,
					1,
				);
				expectEqual("Snapshots of 0.1.0", await snapshotCount(h), 2);
			},
		);
		await openNotesView(page, state.URL);
		await page.getByText("Version 0.2.0.").waitFor({ timeout: 15_000 });
		await writeFirstNote(page, AFTER_SNAPSHOT);
		await h.proves("0.2.0 changed the note after the Snapshot", async () => {
			expectEqual("bodies", await noteBodies(h), [AFTER_SNAPSHOT]);
		});
	} finally {
		notes.stop();
		digest.stop();
	}
}

async function proveRefusal(h: Harness): Promise<void> {
	const { page, state } = h;
	await h.proves(
		"precondition: 0.2.0 runs, the view exists, nothing queued",
		async () => {
			expectEqual("stored", await stored(h), {
				version: "0.2.0",
				snapshot: null,
				replaced: null,
			});
			expectEqual("view exists", await hasView(h), true);
		},
	);
	const auditsBefore = await downgradeAudits(h);
	await openAdministration(page, state.URL);
	await h.capture("before-downgrade");
	await page
		.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
		.click();
	await h.capture("downgrade-dialog");
	await page.getByRole("button", { name: "Abbrechen" }).click();
	const answer = await confirmDowngrade(page);
	await h.proves(
		`confirming answers 409 ${BLOCKED} and the detail names ${VIEW}`,
		async () => {
			expectEqual("status", answer.status, 409);
			if (!answer.text.includes(BLOCKED) || !answer.text.includes(VIEW))
				throw new Error(`answer ${answer.text}`);
		},
	);
	h.observe(`answer of core.downgradePlugin: ${answer.text}`);
	await h.proves(`the page's status shows "${REFUSAL}", no alert`, async () => {
		await page
			.getByRole("status")
			.filter({ hasText: REFUSAL })
			.first()
			.waitFor({ timeout: 1000 });
		expectEqual(
			"alerts with the notice",
			await page.getByRole("alert").filter({ hasText: REFUSAL }).count(),
			0,
		);
	});
	await h.proves(
		"nothing changed: 0.2.0 stored, no Snapshot queued, no restart pending, row Aktiv",
		async () => {
			expectEqual("stored", await stored(h), {
				version: "0.2.0",
				snapshot: null,
				replaced: null,
			});
			await page
				.getByText("Kein Neustart steht aus.")
				.waitFor({ timeout: 1000 });
			await page
				.getByRole("row", { name: /acme notes 0\.2\.0 Aktiv/ })
				.waitFor({ timeout: 1000 });
		},
	);
	await h.proves("no succeeded core.downgradePlugin audit entry", async () => {
		expectEqual(
			"succeeded",
			(await downgradeAudits(h)).succeeded ?? 0,
			auditsBefore.succeeded ?? 0,
		);
	});
	h.observe(
		`core.downgradePlugin audit entries by result, before ${JSON.stringify(auditsBefore)}, after ${JSON.stringify(await downgradeAudits(h))}`,
	);
	await h.capture("downgrade-refused");
}

/** Desktop only, after the refusal: the next start runs; uninstalling the view's plugin clears the way. */
async function restartAndRemoveObstacle(h: Harness): Promise<void> {
	const { page, state } = h;
	const startedBefore = logCount(state.SERVER_LOG, STARTED);
	const failedBefore = logCount(state.SERVER_LOG, START_FAILED);
	const restoredBefore = logCount(state.SERVER_LOG, RESTORED);
	restart(state.RUN_ID);
	await h.proves(
		"the start after the refusal runs: instance started, no start failure, no restore, note unchanged",
		async () => {
			expectEqual(
				"started",
				logCount(state.SERVER_LOG, STARTED) - startedBefore,
				1,
			);
			expectEqual(
				"failed",
				logCount(state.SERVER_LOG, START_FAILED) - failedBefore,
				0,
			);
			expectEqual(
				"restored",
				logCount(state.SERVER_LOG, RESTORED) - restoredBefore,
				0,
			);
			expectEqual("bodies", await noteBodies(h), [AFTER_SNAPSHOT]);
		},
	);
	await openNotesView(page, state.URL);
	await h.proves("the notes view still shows 0.2.0", async () => {
		await page.getByText("Version 0.2.0.").waitFor({ timeout: 1000 });
	});
	await h.capture("running-after-refusal");

	await openAdministration(page, state.URL);
	await page.getByRole("button", { name: `${DIGEST} deinstallieren` }).click();
	await page.getByRole("radio", { name: /Daten löschen/ }).check();
	await h.capture("uninstall-digest-dialog");
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Deinstallieren" })
		.click();
	await page
		.getByText(
			`${DIGEST} ist deinstalliert; der nächste Start löscht seine Daten.`,
		)
		.waitFor();
	restart(state.RUN_ID);
	await h.proves("the start after the uninstall dropped the view", async () => {
		expectEqual("view exists", await hasView(h), false);
	});

	await openAdministration(page, state.URL);
	const auditsBefore = await downgradeAudits(h);
	const answer = await confirmDowngrade(page);
	await h.proves(
		"without the view the same downgrade is accepted and queues the Snapshot",
		async () => {
			expectEqual("status", answer.status, 200);
			await page
				.getByText(`${PLUGIN} ist von 0.2.0 auf 0.1.0 zurückgerollt.`, {
					exact: false,
				})
				.waitFor({ timeout: 1000 });
			const now = await stored(h);
			expectEqual("version", now?.version, "0.1.0");
			if (now?.snapshot === null) throw new Error("no Snapshot queued");
			expectEqual(
				"succeeded audits",
				((await downgradeAudits(h)).succeeded ?? 0) -
					(auditsBefore.succeeded ?? 0),
				1,
			);
		},
	);
	await h.capture("downgrade-accepted");
	const restoredBeforeAccepted = logCount(state.SERVER_LOG, RESTORED);
	restart(state.RUN_ID);
	await h.proves(
		"the next start restores the Snapshot and its note",
		async () => {
			expectEqual(
				"restored",
				logCount(state.SERVER_LOG, RESTORED) - restoredBeforeAccepted,
				1,
			);
			expectEqual("bodies", await noteBodies(h), [IN_SNAPSHOT]);
			expectEqual("stored", await stored(h), {
				version: "0.1.0",
				snapshot: null,
				replaced: null,
			});
		},
	);
	await openNotesView(page, state.URL);
	await h.proves("the notes view shows 0.1.0", async () => {
		await page.getByText("Version 0.1.0.").waitFor({ timeout: 1000 });
	});
	await h.capture("restored-0.1.0");
}

const journey: Journey = {
	title:
		"Zurückrollen abgelehnt, solange eine View eines anderen Plugins vom Schema abhängt",
	session: "admin",
	async run(h) {
		if ((await stored(h)) === undefined) await buildState(h);
		await proveRefusal(h);
		if (h.viewport === "desktop") await restartAndRemoveObstacle(h);
	},
};

export default journey;
