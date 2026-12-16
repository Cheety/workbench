/**
 * Migration `0076_remember_the_started_artifact_of_plugins.sql` on a database an older Workbench already uses
 * (#222, ADR-0084): on the base without the migration, `acme/notes` 0.1.0 is installed and started, a note
 * written, and the update to 0.2.0 queued without a restart. `upgrade-instance.sh` then restarts the same run
 * (port, database) on this checkout's HEAD, as an operator's upgrade would. That start applies 0076, still takes
 * the Snapshot of 0.1.0 for the pending update (the migration marks the replaced version as started), starts
 * 0.2.0 and remembers the artifact of every plugin it started; the inactive `workbench/tasks` stays unremembered.
 *
 * Needs a fresh run launched from a checkout of the base without the fix (`launch.sh` of that checkout, same
 * run directory) and `build-notes-source.sh <run-id>`. Runs at desktop only: install and upgrade cannot be
 * undone in one run; the other viewports record an observation. Leaves `acme/notes` 0.2.0 active and the
 * source `acme` behind.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/notes";
const VERSIONS = ["0.1.0", "0.2.0"] as const;
const MIGRATION = "0076_remember_the_started_artifact_of_plugins.sql";
const COMMAND = "Acme-Notiz anlegen";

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

function logLines(serverLog: string, ...parts: readonly string[]): string[] {
	return readFileSync(serverLog, "utf8")
		.split("\n")
		.filter((line) => parts.every((part) => line.includes(part)));
}

async function hasStartedDigestColumn(h: Harness): Promise<boolean> {
	const rows = await h.query(
		`SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'core' AND table_name = 'plugins' AND column_name = 'started_digest'`,
	);
	return rows.length === 1;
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

const journey: Journey = {
	title:
		"Migration 0076 auf einer bestehenden Datenbank: ausstehendes Update behält seinen Snapshot",
	session: "admin",
	async run(h) {
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-started-artifact-migration runs at desktop only: install and upgrade cannot be undone in one run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const { page, state } = h;
		const source = startSource(state.RUN_DIR);
		const written = `Stand von 0.1.0 ${crypto.randomUUID().slice(0, 8)}`;
		try {
			await h.proves(
				`the run started on the base: no ${MIGRATION}, no column started_digest, ${PLUGIN} not installed`,
				async () => {
					expectEqual(
						"migration rows",
						(
							await h.query(
								`SELECT 1 FROM core.migrations WHERE schema_name = 'core' AND migration = '${MIGRATION}'`,
							)
						).length,
						0,
					);
					expectEqual("column", await hasStartedDigestColumn(h), false);
					expectEqual(
						"rows",
						(
							await h.query(
								"SELECT 1 FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
							)
						).length,
						0,
					);
				},
			);

			// 1. On the base: 0.1.0 installed, started, a note.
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
			runScript("restart.sh", [state.RUN_ID]);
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
				.fill(written);
			await h.proves("on the base 0.1.0 runs and stored the note", async () => {
				await page.getByText("Version 0.1.0.").waitFor({ timeout: 1000 });
				const rows = await h.query(
					"SELECT coalesce(body, '') AS body FROM plugin_acme__notes.notes",
				);
				expectEqual(
					"bodies",
					rows.map((row) => row.body),
					[written],
				);
			});

			// 2. On the base: the update to 0.2.0 queued, no restart.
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
				.waitFor({ timeout: 15_000 });
			const [pending] = await h.query(
				"SELECT replaced_version, replaced_digest FROM core.plugins WHERE publisher = 'acme' AND name = 'notes'",
			);
			await h.proves(
				"on the base the update is pending (replaced_version 0.1.0)",
				async () => {
					expectEqual("replaced_version", pending?.replaced_version, "0.1.0");
				},
			);
			await h.capture("pending-update-on-base");

			// 3. The operator upgrades the Workbench to this checkout.
			const appliedBefore = logLines(state.SERVER_LOG, MIGRATION).length;
			const version = String(
				JSON.parse(
					readFileSync(
						join(import.meta.dir, "../../../../../packages/core/package.json"),
						"utf8",
					),
				).version,
			);
			runScript("upgrade-instance.sh", [state.RUN_ID, version]);
			await h.proves(
				`the upgraded start applied ${MIGRATION} and started the instance`,
				async () => {
					expectEqual(
						"log 'migration applied' 0076",
						logLines(
							state.SERVER_LOG,
							'"message":"migration applied"',
							MIGRATION,
						).length - appliedBefore,
						1,
					);
					expectEqual("column", await hasStartedDigestColumn(h), true);
					expectEqual(
						"migration rows",
						(
							await h.query(
								`SELECT 1 FROM core.migrations WHERE schema_name = 'core' AND migration = '${MIGRATION}'`,
							)
						).length,
						1,
					);
				},
			);
			await h.proves(
				"the pending update kept its Snapshot of 0.1.0 (log 'plugin snapshot taken')",
				async () => {
					const rows = await h.query(
						`SELECT version, replaced_by_version, digest FROM core.plugin_snapshots WHERE plugin = '${PLUGIN}'`,
					);
					expectEqual("snapshots", rows, [
						{
							version: "0.1.0",
							replaced_by_version: "0.2.0",
							digest: pending?.replaced_digest,
						},
					]);
					expectEqual(
						"log",
						logLines(
							state.SERVER_LOG,
							'"message":"plugin snapshot taken"',
							PLUGIN,
						).length,
						1,
					);
				},
			);
			await h.proves(
				"the start remembered each started plugin; inactive workbench/tasks stays unremembered",
				async () => {
					const rows = await h.query(
						`SELECT publisher || '/' || name AS plugin, active, version,
							started_digest = digest AS is_current, started_digest IS NULL AS is_unremembered
						FROM core.plugins ORDER BY 1`,
					);
					expectEqual(
						"plugins",
						rows.map((row) => [
							row.plugin,
							row.active,
							row.is_current,
							row.is_unremembered,
						]),
						[
							["acme/notes", true, true, false],
							["workbench/default-layout", true, true, false],
							["workbench/reference", true, true, false],
							["workbench/tasks", false, null, true],
						],
					);
					expectEqual(
						"log 'started artifacts not remembered'",
						logLines(
							state.SERVER_LOG,
							'"message":"started artifacts not remembered"',
						).length,
						0,
					);
				},
			);
			await openNotesView(page, state.URL);
			await h.proves("0.2.0 runs with the note of 0.1.0", async () => {
				await page.getByText("Version 0.2.0.").waitFor({ timeout: 1000 });
				await page
					.getByRole("button", { name: "Notiz ohne Titel" })
					.first()
					.click();
				expectEqual(
					"textbox",
					await page
						.getByRole("textbox", { name: "Inhalt der Notiz" })
						.inputValue(),
					written,
				);
			});
			await openAdministration(page, state.URL);
			await h.proves(
				"the administration offers the downgrade to 0.1.0",
				async () => {
					await page
						.getByRole("button", { name: `${PLUGIN} auf 0.1.0 zurückrollen` })
						.waitFor({ timeout: 1000 });
				},
			);
			await h.capture("after-upgrade");
		} finally {
			source.stop();
		}
	},
};

export default journey;
