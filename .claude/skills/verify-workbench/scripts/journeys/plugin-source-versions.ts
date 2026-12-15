/**
 * A source whose `workbench-source.json` offers a version that is not SemVer (`nightly`) is refused as
 * `core.source_invalid` (README "Quellen", issue #210) on every path that fetches it, and nothing it offers is
 * stored:
 *
 * - "Quelle hinzufügen": 422, the alert "Die Quelle liefert keine gültige workbench-source.json.", no row;
 * - "URL ändern" to a URL that offers `nightly`: the same alert, URL and offers stay;
 * - "Token hinterlegen" while the source offers `nightly`: the alert in the dialog, the source stays public;
 * - "Nach Updates suchen": the source is "Nicht geprüft", its failure is `core.source_invalid`, its last offer
 *   stays, and the installed plugins still list.
 *
 * A source on 127.0.0.1 in the journey's process serves a document under its own publisher per viewport; `mode`
 * switches `/workbench-source.json` between a SemVer-only offer and one with `nightly`, `/nightly.json` always
 * offers `nightly`. Its artifact URL is never fetched. Last, the source is removed, so the journey repeats at
 * every viewport on one run.
 */
import type { Harness, Journey } from "../drive.ts";

const NOT_VALID = "Die Quelle liefert keine gültige workbench-source.json.";
const VALID_VERSION = "1.0.0";
const NOT_SEMVER = "nightly";

type Mode = "semver" | "nightly";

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

function startSource(publisher: string) {
	let mode: Mode = "nightly";
	const offer = (versions: readonly string[]) => ({
		format: 1,
		publisher,
		plugins: versions.map((version) => ({
			id: `${publisher}/notes`,
			version,
			artifact: {
				url: "https://example.org/never-fetched.tar.gz",
				sha256: "0".repeat(64),
			},
		})),
		signature: null,
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/workbench-source.json")
				return Response.json(
					offer(
						mode === "semver" ? [VALID_VERSION] : [VALID_VERSION, NOT_SEMVER],
					),
				);
			if (path === "/nightly.json")
				return Response.json(offer([VALID_VERSION, NOT_SEMVER]));
			return new Response("not found", { status: 404 });
		},
	});
	const base = `http://127.0.0.1:${server.port}`;
	return {
		url: `${base}/workbench-source.json`,
		nightlyUrl: `${base}/nightly.json`,
		offerSemVerOnly: () => {
			mode = "semver";
		},
		offerNightly: () => {
			mode = "nightly";
		},
		stop: () => server.stop(true),
	};
}

type StoredSource = {
	readonly url: string;
	readonly versions: readonly string[];
	readonly tokenSecret: string | null;
};

async function storedSource(
	h: Harness,
	publisher: string,
): Promise<StoredSource | null> {
	const [row] = await h.query(
		`SELECT url, token_secret,
			(SELECT coalesce(jsonb_agg(o->>'version'), '[]'::jsonb) FROM jsonb_array_elements(offered) o) AS versions
		FROM core.plugin_sources WHERE publisher = '${publisher}'`,
	);
	if (row === undefined) return null;
	return {
		url: String(row.url),
		versions: Array.isArray(row.versions) ? row.versions.map(String) : [],
		tokenSecret: row.token_secret === null ? null : String(row.token_secret),
	};
}

async function succeededAudits(
	h: Harness,
	operation: string,
	publisher: string,
): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE operation = '${operation}' AND result = 'succeeded' AND subject_source_publisher = '${publisher}'`,
	);
	return Number(row?.n);
}

const journey: Journey = {
	title:
		"A source offering a version that is not SemVer is refused when added, on a URL change, a token change and the update check",
	session: "admin",
	async run(h) {
		const { page, state, viewport } = h;
		const publisher = `semver-${viewport}-${crypto.randomUUID().slice(0, 6)}`;
		const source = startSource(publisher);
		const operation = (name: string) =>
			page.waitForResponse((response) =>
				response.url().endsWith(`/core.${name}`),
			);
		try {
			const sources = page.getByRole("region", { name: "Quellen" });
			const alert = sources.getByRole("alert").first();
			const item = sources
				.getByRole("listitem")
				.filter({ has: page.getByRole("heading", { name: publisher }) });

			await page.goto(`${state.URL}?page=plugins`);
			await sources
				.getByLabel("URL einer workbench-source.json")
				.fill(source.url);
			const added = operation("addSource");
			await sources.getByRole("button", { name: "Quelle hinzufügen" }).click();
			const refusedAdd = await added;
			const refusedAddBody: unknown = await refusedAdd.json();
			h.observe(
				`addSource with ${NOT_SEMVER}: ${refusedAdd.status()} ${JSON.stringify(refusedAddBody)}`,
			);
			await h.proves(
				`adding a source that offers "${NOT_SEMVER}" answers 422 core.source_invalid naming the version`,
				async () => {
					expectEqual("status", refusedAdd.status(), 422);
					expectEqual(
						"code",
						fieldOf(refusedAddBody, "code"),
						"core.source_invalid",
					);
					const detail = String(fieldOf(refusedAddBody, "detail"));
					if (!detail.includes("SemVer"))
						throw new Error(`detail does not name SemVer: ${detail}`);
				},
			);
			await h.proves(
				`the page alerts "${NOT_VALID}" and stores neither the source nor an audit entry`,
				async () => {
					await alert
						.getByText(NOT_VALID, { exact: true })
						.waitFor({ timeout: 1_000 });
					expectEqual("stored", await storedSource(h, publisher), null);
					expectEqual(
						"succeeded core.addSource",
						await succeededAudits(h, "core.addSource", publisher),
						0,
					);
				},
			);
			await h.capture("add-refused");

			source.offerSemVerOnly();
			await sources
				.getByLabel("URL einer workbench-source.json")
				.fill(source.url);
			await sources.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await h.proves(
				`the same source offering only ${VALID_VERSION} is added and stores that offer`,
				async () => {
					await sources
						.getByRole("status")
						.first()
						.getByText(`Die Quelle ${publisher} ist hinzugefügt`, {
							exact: false,
						})
						.waitFor({ timeout: 1_000 });
					expectEqual("stored", await storedSource(h, publisher), {
						url: source.url,
						versions: [VALID_VERSION],
						tokenSecret: null,
					});
				},
			);
			await h.capture("semver-source-added");

			await item
				.getByLabel(`Neue URL der Quelle ${publisher}`)
				.fill(source.nightlyUrl);
			const changed = operation("changeSourceUrl");
			await item
				.getByRole("button", { name: `URL ändern (Quelle ${publisher})` })
				.click();
			const refusedChange = await changed;
			const refusedChangeBody: unknown = await refusedChange.json();
			h.observe(
				`changeSourceUrl to ${NOT_SEMVER}: ${refusedChange.status()} ${JSON.stringify(refusedChangeBody)}`,
			);
			await h.proves(
				`changing the URL to one offering "${NOT_SEMVER}" is refused with core.source_invalid; URL and offer stay`,
				async () => {
					expectEqual("status", refusedChange.status(), 422);
					expectEqual(
						"code",
						fieldOf(refusedChangeBody, "code"),
						"core.source_invalid",
					);
					await sources
						.getByRole("alert")
						.getByText(NOT_VALID, { exact: true })
						.first()
						.waitFor({ timeout: 1_000 });
					expectEqual("stored", await storedSource(h, publisher), {
						url: source.url,
						versions: [VALID_VERSION],
						tokenSecret: null,
					});
				},
			);
			await h.capture("url-change-refused");

			source.offerNightly();
			await item
				.getByRole("button", {
					name: `Token hinterlegen (Quelle ${publisher})`,
				})
				.click();
			const dialog = page.getByRole("dialog", {
				name: `Token für die Quelle ${publisher} hinterlegen`,
			});
			await dialog
				.getByLabel("Neues Token")
				.fill(`token${crypto.randomUUID().replaceAll("-", "")}`);
			const tokenChanged = operation("changeSourceToken");
			await dialog
				.getByRole("button", { name: "Token prüfen und speichern" })
				.click();
			const refusedToken = await tokenChanged;
			const refusedTokenBody: unknown = await refusedToken.json();
			h.observe(
				`changeSourceToken while offering ${NOT_SEMVER}: ${refusedToken.status()} ${JSON.stringify(refusedTokenBody)}`,
			);
			await h.proves(
				`a token set while the source offers "${NOT_SEMVER}" is refused with core.source_invalid; the source stays public`,
				async () => {
					expectEqual("status", refusedToken.status(), 422);
					expectEqual(
						"code",
						fieldOf(refusedTokenBody, "code"),
						"core.source_invalid",
					);
					await dialog.getByRole("alert").waitFor({ timeout: 1_000 });
					expectEqual("stored", await storedSource(h, publisher), {
						url: source.url,
						versions: [VALID_VERSION],
						tokenSecret: null,
					});
				},
			);
			h.observe(
				`token dialog alert: ${await dialog.getByRole("alert").textContent()}`,
			);
			await h.capture("token-refused");
			await dialog.getByRole("button", { name: "Abbrechen" }).click();

			const checked = operation("checkForUpdates");
			await page.getByRole("button", { name: "Nach Updates suchen" }).click();
			const check = await checked;
			const checkBody: unknown = await check.json();
			h.observe(
				`checkForUpdates while offering ${NOT_SEMVER}: ${check.status()} ${JSON.stringify(checkBody)}`,
			);
			await h.proves(
				`the update check reports the source as not checked with core.source_invalid and keeps its last offer`,
				async () => {
					expectEqual("status", check.status(), 200);
					const checkedSources = fieldOf(
						fieldOf(checkBody, "data") ?? checkBody,
						"sources",
					);
					if (!Array.isArray(checkedSources))
						throw new Error("no sources in the answer");
					const ours = checkedSources.find(
						(entry) => fieldOf(entry, "publisher") === publisher,
					);
					expectEqual(
						"failure code",
						fieldOf(fieldOf(ours, "failure"), "code"),
						"core.source_invalid",
					);
					expectEqual(
						"stored versions",
						(await storedSource(h, publisher))?.versions,
						[VALID_VERSION],
					);
				},
			);
			await h.proves(
				`the page says the source was not checked and still lists the installed plugins`,
				async () => {
					await page
						.getByRole("status")
						.getByText(`Nicht geprüft: ${publisher}.`, { exact: false })
						.waitFor({ timeout: 1_000 });
					await page
						.getByRole("table", { name: "Installierte Plugins" })
						.getByRole("row", { name: /workbench reference/ })
						.waitFor({ timeout: 1_000 });
					if (
						await page
							.getByText(
								"Die installierten Plugins konnten nicht geladen werden.",
							)
							.isVisible()
					)
						throw new Error("the installed plugins failed to load");
				},
			);
			await h.capture("update-check-not-checked");
			await page.evaluate(() =>
				document.documentElement.setAttribute("data-theme", "dark"),
			);
			await h.capture("update-check-not-checked-dark");
			await page.evaluate(() =>
				document.documentElement.removeAttribute("data-theme"),
			);

			await item
				.getByRole("button", { name: `Quelle ${publisher} entfernen` })
				.click();
			await h.proves(`the source ${publisher} is removed`, async () => {
				expectEqual("stored", await storedSource(h, publisher), null);
			});
		} finally {
			source.stop();
		}
	},
};

export default journey;
