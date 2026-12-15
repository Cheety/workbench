/**
 * An offer whose version is not SemVer that an older Workbench already stored (issue #210): the operator's path
 * from a release that accepted `nightly` to one that refuses it. On the old code the source `acme` offering
 * `acme/gallery` 0.1.0, 0.2.0 and `nightly` is added and 0.1.0 installed; the installed plugins then fail to
 * load (the control that the run really started on the old code). `upgrade-instance.sh` of this checkout then
 * restarts the same run (port, database) on this checkout's HEAD as Workbench 0.1.1, as an operator's upgrade
 * would; `restart.sh` alone keeps the launching checkout (`REPO` in `state.env`). After that the stored
 * `nightly` offer stays in `core.plugin_sources`, the installed plugins list again with 0.2.0 as the update, and
 * "Nach Updates suchen" reports `acme` as not checked (`core.source_invalid`) and still names 0.2.0.
 *
 * Needs a fresh run launched from a checkout of the base without the fix (`launch.sh` of that checkout, same
 * run directory) and `build-gallery-source.sh <run-id>`. Runs at desktop only: install and upgrade cannot be
 * undone in one run; the other viewports record an observation. Leaves `acme/gallery` installed and the source
 * `acme` behind.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { Harness, Journey, Page } from "../drive.ts";

const PLUGIN = "acme/gallery";
const INSTALLED = "0.1.0";
const UPDATE = "0.2.0";
const NOT_SEMVER = "nightly";
const UPGRADED_WORKBENCH = "0.1.1";
const LOAD_FAILED = "Die installierten Plugins konnten nicht geladen werden.";

function runScript(name: string, args: readonly string[]): string {
	const script = join(import.meta.dir, "..", name);
	const result = spawnSync(script, args, { encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`${name} failed: ${result.stderr || result.stdout}`);
	return result.stdout;
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (JSON.stringify(actual) !== JSON.stringify(expected))
		throw new Error(
			`${label}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`,
		);
}

function fieldOf(body: unknown, field: string): unknown {
	return typeof body === "object" && body !== null && field in body
		? Object.getOwnPropertyDescriptor(body, field)?.value
		: undefined;
}

/** Serves the built gallery source, its one plugin offered as 0.1.0, 0.2.0 and `nightly` (same artifact). */
function startSource(runDirectory: string) {
	const root = join(runDirectory, "gallery-source", INSTALLED);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/workbench-source.json") {
				const document: unknown = JSON.parse(
					readFileSync(join(root, "workbench-source.json"), "utf8").replaceAll(
						"http://127.0.0.1:9/",
						`http://127.0.0.1:${server.port}/`,
					),
				);
				const plugins = fieldOf(document, "plugins");
				if (!Array.isArray(plugins) || plugins.length !== 1)
					throw new Error("the gallery source has not exactly one plugin");
				const [gallery] = plugins;
				return Response.json({
					...(typeof document === "object" ? document : {}),
					plugins: [INSTALLED, UPDATE, NOT_SEMVER].map((version) => ({
						...gallery,
						version,
					})),
				});
			}
			if (path !== `/acme-gallery-${INSTALLED}.tar.gz`)
				return new Response("not found", { status: 404 });
			return new Response(Bun.file(join(root, path.slice(1))));
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		stop: () => server.stop(true),
	};
}

async function storedVersions(h: Harness): Promise<readonly string[]> {
	const [row] = await h.query(
		`SELECT (SELECT coalesce(jsonb_agg(o->>'version'), '[]'::jsonb) FROM jsonb_array_elements(offered) o) AS versions
		FROM core.plugin_sources WHERE publisher = 'acme'`,
	);
	return Array.isArray(row?.versions) ? row.versions.map(String) : [];
}

function answerOf(page: Page, operation: string) {
	return page.waitForResponse((response) =>
		response.url().endsWith(`/${operation}`),
	);
}

const journey: Journey = {
	title:
		"An offer that is not SemVer stored by the old code no longer breaks the plugin list and the update check after the upgrade",
	session: "admin",
	async run(h) {
		const { page, state } = h;
		if (h.viewport !== "desktop") {
			h.observe(
				"plugin-source-versions-stored runs at desktop only: install and upgrade cannot be undone in one run; mobile and tablet are not verified by this journey",
			);
			return;
		}
		const source = startSource(state.RUN_DIR);
		try {
			const serverPid = () =>
				readFileSync(join(state.RUN_DIR, "server.pid"), "utf8").trim();
			h.observe(
				`server before the upgrade runs from ${readlinkSync(`/proc/${serverPid()}/cwd`)}`,
			);
			const sources = page.getByRole("region", { name: "Quellen" });
			await page.goto(`${state.URL}?page=plugins`);
			await sources
				.getByLabel("URL einer workbench-source.json")
				.fill(source.url);
			await sources.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await h.proves(
				`old code: the source acme offering ${INSTALLED}, ${UPDATE} and ${NOT_SEMVER} is added and all three are stored`,
				async () => {
					await sources
						.getByRole("status")
						.first()
						.getByText("Die Quelle acme ist hinzugefügt", { exact: false })
						.waitFor({ timeout: 1_000 });
					expectEqual("stored versions", await storedVersions(h), [
						INSTALLED,
						UPDATE,
						NOT_SEMVER,
					]);
				},
			);
			await h.capture("old-source-added");

			await page
				.getByRole("button", { name: `${PLUGIN} ${INSTALLED} installieren` })
				.click();
			const installed = answerOf(page, "core.installPlugin");
			await page
				.getByRole("button", { name: "Mit vollem Zugriff installieren" })
				.click();
			const install = await installed;
			h.observe(`old code: core.installPlugin answers ${install.status()}`);
			await h.proves(
				`old code (control): after installing ${PLUGIN} ${INSTALLED} the installed plugins fail to load`,
				async () => {
					expectEqual("install status", install.status(), 200);
					await page
						.getByText(LOAD_FAILED, { exact: true })
						.waitFor({ timeout: 1_000 });
				},
			);
			await h.capture("old-list-broken");

			const upgraded = runScript("upgrade-instance.sh", [
				state.RUN_ID,
				UPGRADED_WORKBENCH,
			]);
			const serverHead = spawnSync(
				"git",
				["-C", readlinkSync(`/proc/${serverPid()}/cwd`), "rev-parse", "HEAD"],
				{ encoding: "utf8" },
			).stdout.trim();
			const ownHead = spawnSync(
				"git",
				["-C", import.meta.dir, "rev-parse", "HEAD"],
				{
					encoding: "utf8",
				},
			).stdout.trim();
			h.observe(upgraded.trim());
			await h.proves(
				`the run now serves this checkout's HEAD ${ownHead.slice(0, 8)} as Workbench ${UPGRADED_WORKBENCH}`,
				async () => expectEqual("server HEAD", serverHead, ownHead),
			);

			const listed = answerOf(page, "core.listInstalledPlugins");
			await page.goto(`${state.URL}?page=plugins`);
			const list = await listed;
			const listBody: unknown = await list.json();
			h.observe(
				`new code: core.listInstalledPlugins answers ${list.status()} ${JSON.stringify(listBody)}`,
			);
			await h.proves(
				`new code: the stored ${NOT_SEMVER} offer is still in core.plugin_sources`,
				async () => {
					expectEqual("stored versions", await storedVersions(h), [
						INSTALLED,
						UPDATE,
						NOT_SEMVER,
					]);
				},
			);
			await h.proves(
				`new code: the installed plugins list again, ${PLUGIN} ${INSTALLED} with the update ${UPDATE}`,
				async () => {
					expectEqual("list status", list.status(), 200);
					const plugins = fieldOf(listBody, "plugins");
					if (!Array.isArray(plugins)) throw new Error("no plugins listed");
					const gallery = plugins.find(
						(plugin) => fieldOf(plugin, "plugin") === PLUGIN,
					);
					expectEqual("version", fieldOf(gallery, "version"), INSTALLED);
					expectEqual(
						"available update",
						fieldOf(fieldOf(gallery, "availableUpdate"), "version"),
						UPDATE,
					);
					await page
						.getByRole("table", { name: "Installierte Plugins" })
						.getByRole("button", {
							name: `${PLUGIN} auf ${UPDATE} aktualisieren`,
						})
						.waitFor({ timeout: 1_000 });
					if (await page.getByText(LOAD_FAILED).isVisible())
						throw new Error("the installed plugins failed to load");
				},
			);
			await h.capture("new-list-works");

			const checked = answerOf(page, "core.checkForUpdates");
			await page.getByRole("button", { name: "Nach Updates suchen" }).click();
			const check = await checked;
			const checkBody: unknown = await check.json();
			h.observe(
				`new code: core.checkForUpdates answers ${check.status()} ${JSON.stringify(checkBody)}`,
			);
			await h.proves(
				`new code: the update check works, reports acme as not checked with core.source_invalid and names ${UPDATE} as the update`,
				async () => {
					expectEqual("status", check.status(), 200);
					const checkedSources = fieldOf(checkBody, "sources");
					if (!Array.isArray(checkedSources))
						throw new Error("no sources in the answer");
					expectEqual(
						"acme failure",
						fieldOf(
							fieldOf(
								checkedSources.find(
									(entry) => fieldOf(entry, "publisher") === "acme",
								),
								"failure",
							),
							"code",
						),
						"core.source_invalid",
					);
					const updates = fieldOf(checkBody, "updates");
					if (!Array.isArray(updates)) throw new Error("no updates");
					expectEqual(
						"updates",
						updates.map((update) => [
							fieldOf(update, "plugin"),
							fieldOf(update, "version"),
						]),
						[[PLUGIN, UPDATE]],
					);
					await page
						.getByRole("status")
						.getByText(
							"Quellen geprüft; 1 Update verfügbar. Nicht geprüft: acme.",
							{ exact: true },
						)
						.waitFor({ timeout: 1_000 });
					await page
						.getByRole("button", {
							name: `${PLUGIN} auf ${UPDATE} aktualisieren`,
						})
						.waitFor({ timeout: 1_000 });
				},
			);
			await h.capture("new-update-check");
			await page.evaluate(() =>
				document.documentElement.setAttribute("data-theme", "dark"),
			);
			await h.capture("new-update-check-dark");
			await page.evaluate(() =>
				document.documentElement.removeAttribute("data-theme"),
			);
		} finally {
			source.stop();
		}
	},
};

export default journey;
