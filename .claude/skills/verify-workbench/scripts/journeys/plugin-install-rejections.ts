/**
 * Installing a plugin whose artifact fails the checks is refused with the problem code of the check and a
 * German notice per code (README "Plugins aus einer Quelle installieren"); nothing is installed. A source on 127.0.0.1 offers,
 * under its own publisher, three plugins whose artifacts match the digest the source names, so each passes the
 * download and fails one artifact check:
 *
 * - `<publisher>/broken`: bytes that are no gzip stream → `core.artifact_invalid`;
 * - `<publisher>/unsafe`: the `acme/gallery` archive with a leading entry `client/../../escape.js`
 *   → `core.artifact_unsafe_path`;
 * - `<publisher>/gallery`: the unchanged `acme/gallery` archive, which names another plugin
 *   → `core.artifact_name_mismatch`.
 *
 * Per plugin: install through the dialog "Mit vollem Zugriff installieren", prove the answer of
 * `core.installPlugin` (status, code, detail), the notice, no row in `core.plugins`, no succeeded audit entry.
 * Last, it removes the source, so it repeats at every viewport on one run.
 *
 * Needs `build-gallery-source.sh <run-id>` before.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tarArchive } from "../../../../../packages/core/src/testing/tarballs.ts";
import type { Harness, Journey } from "../drive.ts";

const VERSION = "0.1.0";
const TAR_END = 1024;

type Rejection = {
	readonly name: string;
	readonly artifact: Uint8Array;
	readonly code: string;
	readonly detail: string;
	readonly notice: string;
};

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

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** The gallery archive with one entry outside its directory in front of its own entries. */
function withEscapingEntry(gallery: Uint8Array): Uint8Array {
	const escaping = tarArchive([
		{ path: "client/../../escape.js", content: "x" },
	]);
	const tar = Bun.gunzipSync(gallery);
	const archive = new Uint8Array(escaping.length - TAR_END + tar.length);
	archive.set(escaping.subarray(0, escaping.length - TAR_END));
	archive.set(tar, escaping.length - TAR_END);
	return Bun.gzipSync(archive);
}

function rejectionsOf(
	runDirectory: string,
	publisher: string,
): readonly Rejection[] {
	const gallery = readFileSync(
		join(
			runDirectory,
			"gallery-source",
			VERSION,
			`acme-gallery-${VERSION}.tar.gz`,
		),
	);
	return [
		{
			name: "broken",
			artifact: new TextEncoder().encode("this is no plugin artifact"),
			code: "core.artifact_invalid",
			detail: "the artifact is invalid: the archive is not gzip-compressed",
			notice: "Das Artefakt ist kein gültiges Plugin-Artefakt.",
		},
		{
			name: "unsafe",
			artifact: withEscapingEntry(gallery),
			code: "core.artifact_unsafe_path",
			detail:
				'the artifact is unsafe: the path "client/../../escape.js" has an empty, . or .. segment',
			notice:
				"Das Artefakt enthält einen Pfad außerhalb seines Verzeichnisses.",
		},
		{
			name: "gallery",
			artifact: gallery,
			code: "core.artifact_name_mismatch",
			detail: `the artifact is invalid: artifact.json describes "acme/gallery" ${VERSION}, the source offers "${publisher}/gallery" ${VERSION}`,
			notice: "Das Artefakt nennt ein anderes Plugin als die Quelle.",
		},
	];
}

/** Serves a source of `publisher` offering each rejection as `<publisher>/<name>` 0.1.0. */
function startSource(publisher: string, rejections: readonly Rejection[]) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path === "/workbench-source.json")
				return Response.json({
					format: 1,
					publisher,
					plugins: rejections.map(({ name, artifact }) => ({
						id: `${publisher}/${name}`,
						version: VERSION,
						artifact: {
							url: `http://127.0.0.1:${server.port}/${name}.tar.gz`,
							sha256: sha256(artifact),
						},
					})),
					signature: null,
				});
			const served = rejections.find(({ name }) => path === `/${name}.tar.gz`);
			return served === undefined
				? new Response("not found", { status: 404 })
				: new Response(served.artifact);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/workbench-source.json`,
		stop: () => server.stop(true),
	};
}

async function isInstalled(h: Harness, publisher: string, name: string) {
	const rows = await h.query(
		`SELECT 1 FROM core.plugins WHERE publisher = '${publisher}' AND name = '${name}'`,
	);
	return rows.length > 0;
}

async function installAudits(h: Harness, plugin: string): Promise<number> {
	const [row] = await h.query(
		`SELECT count(*)::int AS n FROM core.audit_entries
		WHERE operation = 'core.installPlugin' AND result = 'succeeded' AND subject_plugin = '${plugin}'`,
	);
	return Number(row?.n);
}

const journey: Journey = {
	title:
		"Install refused for an invalid artifact, an artifact with a path outside its directory and one naming another plugin",
	session: "admin",
	async run(h) {
		const { page, state, viewport } = h;
		const publisher = `rejects-${viewport}-${crypto.randomUUID().slice(0, 6)}`;
		const rejections = rejectionsOf(state.RUN_DIR, publisher);
		const source = startSource(publisher, rejections);
		try {
			await page.goto(`${state.URL}?page=plugins`);
			await page
				.getByRole("textbox", { name: "URL einer workbench-source.json" })
				.fill(source.url);
			await page.getByRole("button", { name: "Quelle hinzufügen" }).click();
			await h.proves(
				`the source ${publisher} offers the three plugins`,
				async () => {
					for (const { name } of rejections)
						await page
							.getByRole("button", {
								name: `${publisher}/${name} ${VERSION} installieren`,
							})
							.waitFor({ timeout: 1_000 });
				},
			);
			await h.capture("source-added");

			for (const rejection of rejections) {
				const plugin = `${publisher}/${rejection.name}`;
				await page
					.getByRole("button", { name: `${plugin} ${VERSION} installieren` })
					.click();
				const answer = page.waitForResponse((response) =>
					response.url().endsWith("/api/operations/core.installPlugin"),
				);
				await page
					.getByRole("button", { name: "Mit vollem Zugriff installieren" })
					.click();
				const response = await answer;
				const body: unknown = await response.json();
				h.observe(`${plugin}: ${response.status()} ${JSON.stringify(body)}`);
				await h.proves(
					`${plugin}: core.installPlugin answers 422 ${rejection.code} with "${rejection.detail}"`,
					async () => {
						expectEqual("status", response.status(), 422);
						expectEqual("code", fieldOf(body, "code"), rejection.code);
						expectEqual("detail", fieldOf(body, "detail"), rejection.detail);
					},
				);
				await h.proves(
					`${plugin}: the page says "${rejection.notice}"`,
					async () => {
						await page
							.getByRole("status")
							.getByText(rejection.notice, { exact: true })
							.waitFor({ timeout: 1_000 });
					},
				);
				await h.capture(`rejected-${rejection.name}`);
				await h.proves(
					`${plugin}: not in core.plugins, no succeeded core.installPlugin audit entry`,
					async () => {
						expectEqual(
							"installed",
							await isInstalled(h, publisher, rejection.name),
							false,
						);
						expectEqual("audits", await installAudits(h, plugin), 0);
					},
				);
			}

			await page
				.getByRole("button", { name: `Quelle ${publisher} entfernen` })
				.click();
			await h.proves(`the source ${publisher} is removed`, async () => {
				const rows = await h.query(
					`SELECT 1 FROM core.plugin_sources WHERE publisher = '${publisher}'`,
				);
				expectEqual("sources", rows.length, 0);
			});
		} finally {
			source.stop();
		}
	},
};

export default journey;
