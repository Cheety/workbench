import { describe, expect, test } from "bun:test";
import type { ArtifactDescription } from "./artifact-format.ts";
import { verifyArtifactDescription } from "./plugin-artifacts.ts";
import { type TarEntry, tarball } from "./testing/tarballs.ts";

const DESCRIPTION: ArtifactDescription = {
	format: 1,
	plugin: "acme/notes",
	version: "1.0.0",
	essential: false,
	server: "server/plugin.js",
	migrations: [],
	client: {
		entry: "client/index-a1.js",
		stylesheet: "client/styles-b2.css",
		catalog: "catalog.json",
	},
};

const VALID_CATALOG = {
	messages: { en: { notes: "Notes" }, de: { notes: "Notizen" } },
	views: [{ id: "notes", title: "notes", regions: ["main"] }],
};

function artifactWithOrder(
	entries: readonly TarEntry[],
): Uint8Array<ArrayBuffer> {
	return tarball([
		...entries,
		{ path: "client/index-a1.js", content: "export default {};" },
		{ path: "client/styles-b2.css", content: ".notes{}" },
		{ path: "server/plugin.js", content: "export default {};" },
	]);
}

describe("verifying the description of an artifact without unpacking every file", () => {
	test("validates description and catalog regardless of whether catalog.json appears before or after artifact.json", async () => {
		const descriptionEntry = {
			path: "artifact.json",
			content: JSON.stringify(DESCRIPTION),
		};
		const catalogEntry = {
			path: "catalog.json",
			content: JSON.stringify(VALID_CATALOG),
		};

		const catalogAfter = await verifyArtifactDescription(
			artifactWithOrder([descriptionEntry, catalogEntry]),
			{ pluginId: "acme/notes", version: "1.0.0" },
		);
		const catalogBefore = await verifyArtifactDescription(
			artifactWithOrder([
				{ path: "000-junk.bin", content: "ignored after artifact.json" },
				catalogEntry,
				descriptionEntry,
			]),
			{ pluginId: "acme/notes", version: "1.0.0" },
		);

		expect(catalogAfter).toMatchObject({
			kind: "verified",
			description: { plugin: "acme/notes" },
		});
		expect(catalogBefore).toMatchObject({
			kind: "verified",
			description: { plugin: "acme/notes" },
		});
	});

	test("rejects an invalid catalog even when it appears before artifact.json", async () => {
		const bytes = artifactWithOrder([
			{ path: "catalog.json", content: JSON.stringify({ views: [{ id: 1 }] }) },
			{ path: "artifact.json", content: JSON.stringify(DESCRIPTION) },
		]);

		await expect(
			verifyArtifactDescription(bytes, {
				pluginId: "acme/notes",
				version: "1.0.0",
			}),
		).resolves.toEqual({
			kind: "invalid",
			problem: "catalog_invalid",
			message: expect.stringMatching(
				/^the artifact is invalid: the catalog "catalog\.json" is invalid: .*views\[0\]\.id/s,
			),
		});
	});

	test("rejects a private catalog path placed inside client/", async () => {
		const badDescription: ArtifactDescription = {
			...DESCRIPTION,
			client: {
				entry: "client/index-a1.js",
				stylesheet: "client/styles-b2.css",
				catalog: "client/catalog.json",
			},
		};
		const bytes = artifactWithOrder([
			{ path: "artifact.json", content: JSON.stringify(badDescription) },
			{ path: "client/catalog.json", content: JSON.stringify(VALID_CATALOG) },
		]);

		await expect(
			verifyArtifactDescription(bytes, {
				pluginId: "acme/notes",
				version: "1.0.0",
			}),
		).resolves.toMatchObject({
			kind: "invalid",
			problem: "malformed",
			message: expect.stringContaining("lies inside client/"),
		});
	});
});
