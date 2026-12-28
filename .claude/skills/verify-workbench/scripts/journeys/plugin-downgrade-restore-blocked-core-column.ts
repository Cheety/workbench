/**
 * A downgrade whose Snapshot holds no value for a NOT NULL column a later Workbench release added to a core table
 * is refused when the admin confirms it (#223): after `upgrade-instance.sh` with the fixture migration
 * `0900_add_a_required_column_to_migrations.sql` (`core.migrations.applied_by text NOT NULL DEFAULT 'core'`),
 * "zurückrollen" answers 409 `core.plugin_snapshot_restore_blocked` naming `core.migrations.applied_by`, the page's
 * status says why, nothing is queued, and the next start runs.
 *
 * Needs a fresh run (acme/notes not installed) and `build-notes-source.sh <run-id>` before. The first viewport
 * builds the state (install 0.1.0, update to 0.2.0 with its Snapshot, the upgrade); every viewport proves the
 * refusal, which changes nothing; desktop, which drive.ts runs last, then restarts.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const NOTES_VERSIONS = ["0.1.0", "0.2.0"] as const;
const COMMAND = "Acme-Notiz anlegen";
const COLUMN = "core.migrations.applied_by";
const MIGRATION = "0900_add_a_required_column_to_migrations.sql";
const TAKEN = "plugin snapshot taken";
const RESTORED = "plugin snapshot restored";
const STARTED = "instance started";
const START_FAILED = "instance failed to start";
const BLOCKED = "core.plugin_snapshot_restore_blocked";
const REFUSAL =
	"Objekte außerhalb des Schemas dieses Plugins hängen davon ab, oder eine Core-Tabelle hat eine Pflichtspalte, für die der Snapshot keinen Wert hält; er lässt sich nicht zurückspielen.";
const DOWNGRADE_PATH = "/api/operations/core.downgradePlugin";
// Derived from the checkout; the upgrade keeps the version and only adds the migration.
const RUNNING_WORKBENCH = String(
	JSON.parse(
		readFileSync(
			join(import.meta.dir, "../../../../../packages/core/package.json"),
			"utf8",
		),
	).version,
);
const NOTE = "Stand nach dem Snapshot vor der Pflichtspalte";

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

/** Serves the built notes source on 127.0.0.1; `offer(versions)` decides which versions workbench-source.json lists. */
function startSource(root: string) {
	let offered: readonly string[] = [NOTES_VERSIONS[0]];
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
			const version = NOTES_VERSIONS.find((candidate) =>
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

function runScript(
	name: string,
	args: readonly string[],
	env: Readonly<Record<string, string>>,
): void {
	const script = join(import.meta.dir, "..", name);
	const result = spawnSync(script, args, {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
	if (result.status !== 0)
		throw new Error(`${name} failed: ${result.stderr || result.stdout}`);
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

async function noteBodies(h: Harness): Promise<string[]> {
	const rows = await h.query(
		"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes ORDER BY created_at, id",
	);
	return rows.map((row) => String(row.body));
}

async function stored(
	h: Harness,
): Promise<Record<string, unknown> | undefined> {
	const [row] = await h.query(
		`SELECT version, snapshot_to_restore::text AS snapshot, replaced_version AS replaced
		FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'`,
	);
	return row;
}

async function hasColumn(h: Harness): Promise<boolean> {
	const rows = await h.query(
		`SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'core' AND table_name = 'migrations' AND column_name = 'applied_by' AND is_nullable = 'NO'`,
	);
	return rows.length === 1;
}

async function succeededDowngrades(h: Harness): Promise<number> {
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

/** First viewport only: install 0.1.0, update to 0.2.0 (Snapshot of 0.1.0), then upgrade the Workbench. */
async function buildState(h: Harness): Promise<void> {
	const { page, state } = h;
	const source = startSource(join(state.RUN_DIR, "notes-source"));
	try {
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
			.getByRole("row", { name: /acme notes 0\.1\.0 Aktiv nach dem Neustart/ })
			.waitFor();
		runScript("restart.sh", [state.RUN_ID], {});
		source.offer(NOTES_VERSIONS);
		await openAdministration(page, state.URL);
		await queueUpdate(page);
		const takenBefore = logCount(state.SERVER_LOG, TAKEN);
		runScript("restart.sh", [state.RUN_ID], {});
		await h.proves(
			"the start after the update took the Snapshot of 0.1.0",
			async () => {
				expectEqual(
					"taken",
					logCount(state.SERVER_LOG, TAKEN) - takenBefore,
					1,
				);
				const rows = await h.query(
					`SELECT count(*)::int AS n FROM core.plugin_snapshot_rows r
				JOIN core.plugin_snapshots s ON s.id = r.snapshot_id
				WHERE s.plugin = '${PLUGIN}' AND s.version = '0.1.0' AND r.relation = 'core.migrations'`,
				);
				if (Number(rows[0]?.n) < 1)
					throw new Error("the Snapshot holds no core.migrations row");
			},
		);
		await page.goto(state.URL);
		await page.getByRole("button", { name: "Acme-Notizen öffnen" }).click();
		await page.getByText("Version 0.2.0.").waitFor({ timeout: 15_000 });
		await page.getByRole("button", { name: "Commands" }).click();
		await page.getByRole("combobox", { name: "Commands suchen" }).fill("Acme");
		await page.getByRole("option", { name: new RegExp(COMMAND) }).click();
		await page
			.getByRole("button", { name: "Notiz ohne Titel" })
			.first()
			.click();
		await page.getByRole("textbox", { name: "Inhalt der Notiz" }).fill(NOTE);
		await h.proves("0.2.0 stores a note after the Snapshot", async () => {
			expectEqual("bodies", await noteBodies(h), [NOTE]);
		});
		await h.proves(
			"control: before the upgrade the page offers the downgrade and core.migrations has no applied_by",
			async () => {
				await openAdministration(page, state.URL);
				await page
					.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
					.waitFor({ timeout: 1000 });
				expectEqual("column", await hasColumn(h), false);
			},
		);

		runScript("upgrade-instance.sh", [state.RUN_ID, RUNNING_WORKBENCH], {
			CORE_MIGRATION: join(
				import.meta.dir,
				"../fixtures/core-required-column",
				MIGRATION,
			),
		});
		await h.proves(
			`the upgraded start applied ${MIGRATION}: ${COLUMN} is NOT NULL`,
			async () => {
				expectEqual("column", await hasColumn(h), true);
				const rows = await h.query(
					`SELECT 1 FROM core.migrations WHERE schema_name = 'core' AND migration = '${MIGRATION}'`,
				);
				expectEqual("migration row", rows.length, 1);
			},
		);
	} finally {
		source.stop();
	}
}

async function proveRefusal(h: Harness): Promise<void> {
	const { page, state } = h;
	await h.proves(
		"precondition: 0.2.0 runs, nothing queued, the column exists",
		async () => {
			expectEqual("stored", await stored(h), {
				version: "0.2.0",
				snapshot: null,
				replaced: null,
			});
			expectEqual("column", await hasColumn(h), true);
		},
	);
	const auditsBefore = await succeededDowngrades(h);
	await openAdministration(page, state.URL);
	await page
		.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
		.click();
	await h.capture("downgrade-dialog");
	const answer = page.waitForResponse((response) =>
		response.url().endsWith(DOWNGRADE_PATH),
	);
	await page
		.getByRole("button", { name: "Datenverlust hinnehmen und zurückrollen" })
		.click();
	const response = await answer;
	const text = await response.text();
	h.observe(`answer of core.downgradePlugin: ${text}`);
	await h.proves(
		`confirming answers 409 ${BLOCKED} and the detail names ${COLUMN}`,
		async () => {
			expectEqual("status", response.status(), 409);
			if (!text.includes(BLOCKED) || !text.includes(COLUMN))
				throw new Error(`answer ${text}`);
		},
	);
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
		"nothing changed: 0.2.0 stored, no Snapshot queued, no restart pending, no succeeded audit entry",
		async () => {
			expectEqual("stored", await stored(h), {
				version: "0.2.0",
				snapshot: null,
				replaced: null,
			});
			await page
				.getByText("Kein Neustart steht aus.")
				.waitFor({ timeout: 1000 });
			expectEqual(
				"succeeded audits",
				await succeededDowngrades(h),
				auditsBefore,
			);
		},
	);
	await h.capture("downgrade-refused");
}

async function proveNextStart(h: Harness): Promise<void> {
	const { page, state } = h;
	const startedBefore = logCount(state.SERVER_LOG, STARTED);
	const failedBefore = logCount(state.SERVER_LOG, START_FAILED);
	const restoredBefore = logCount(state.SERVER_LOG, RESTORED);
	runScript("restart.sh", [state.RUN_ID], {});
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
			expectEqual("bodies", await noteBodies(h), [NOTE]);
		},
	);
	await page.goto(state.URL);
	await page.getByRole("button", { name: "Acme-Notizen öffnen" }).click();
	await h.proves("the notes view still shows 0.2.0", async () => {
		await page.getByText("Version 0.2.0.").waitFor({ timeout: 15_000 });
	});
	await h.capture("running-after-refusal");
}

const journey: Journey = {
	title:
		"Zurückrollen abgelehnt, wenn eine Core-Tabelle seit dem Snapshot eine Pflichtspalte hat",
	session: "admin",
	async run(h) {
		if ((await stored(h)) === undefined) await buildState(h);
		await proveRefusal(h);
		if (h.viewport === "desktop") await proveNextStart(h);
	},
};

export default journey;
