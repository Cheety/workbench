import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import type { ArtifactDescription } from "./artifact-format.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { findAvailableUpdates } from "./plugin-update-offers.ts";
import {
	type FakeSource,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { tarball } from "./testing/tarballs.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const SOURCE_FILE = "workbench-source.json";

const GALLERY = "acme/gallery";

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
};

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function galleryOf(version: string): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version,
		essential: false,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${GALLERY}" } };\n`,
		},
	]);
}

async function startInstance(): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: 64 * 1024,
		}),
	});
	stops.push(harness.stop);
	return { harness, source };
}

async function succeeded(result: Promise<OperationResult>): Promise<unknown> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(
			`the call failed with ${settled.failure.code}: ${settled.failure.detail}`,
		);
	return settled.output;
}

function call(
	{ harness }: Instance,
	operation: string,
	input: unknown,
): Promise<unknown> {
	return succeeded(
		harness.call({ actor: ADMIN, workspace: null, operation, input }),
	);
}

function offerGallery({ source }: Instance, versions: readonly string[]): void {
	for (const version of versions)
		source.serve(`acme-gallery-${version}.tar.gz`, galleryOf(version));
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: versions.map((version) => ({
				id: GALLERY,
				version,
				requires: {},
				artifact: {
					url: source.urlOf(`acme-gallery-${version}.tar.gz`).href,
					sha256: sha256Of(galleryOf(version)),
				},
			})),
			signature: null,
		}),
	);
}

async function startWithGalleryInstalled(): Promise<Instance> {
	const instance = await startInstance();
	offerGallery(instance, ["1.0.0"]);
	await call(instance, "core.addSource", {
		url: instance.source.urlOf(SOURCE_FILE).href,
	});
	await call(instance, "core.installPlugin", {
		plugin: GALLERY,
		version: "1.0.0",
		digest: sha256Of(galleryOf("1.0.0")),
		isFullAccessAcknowledged: true,
	});
	return instance;
}

function offerOf(version: string): Readonly<Record<string, unknown>> {
	return {
		id: GALLERY,
		version,
		description: null,
		requires: {},
		optional: {},
		sha256: sha256Of(galleryOf(version)),
	};
}

async function storeGalleryOffers(
	{ harness }: Instance,
	versions: readonly string[],
): Promise<void> {
	await harness.sql`
		UPDATE core.plugin_sources
		SET offered = ${JSON.stringify(versions.map(offerOf))}::text::jsonb
		WHERE publisher = 'acme'`;
}

describe("the available updates", () => {
	test("name a plugin offered in several newer versions once, with the newest version by SemVer", async () => {
		const instance = await startWithGalleryInstalled();
		offerGallery(instance, ["1.0.0", "10.0.0", "2.0.0", "0.9.0"]);
		await call(instance, "core.checkForUpdates", {});

		const updates = await findAvailableUpdates(instance.harness.sql);

		expect(updates).toEqual([
			{
				plugin: GALLERY,
				installedVersion: "1.0.0",
				version: "10.0.0",
				digest: sha256Of(galleryOf("10.0.0")),
			},
		]);
	});

	test("are empty while the source offers no version newer than the installed one", async () => {
		const instance = await startWithGalleryInstalled();
		offerGallery(instance, ["0.9.0", "1.0.0"]);
		await call(instance, "core.checkForUpdates", {});

		const updates = await findAvailableUpdates(instance.harness.sql);

		expect(updates).toEqual([]);
	});

	describe("with a stored offer whose version is not SemVer", () => {
		test("leave the plugin list working with the SemVer offer as update", async () => {
			const instance = await startWithGalleryInstalled();
			await storeGalleryOffers(instance, ["1.0.0", "nightly", "2.0.0"]);

			const listed = await call(instance, "core.listInstalledPlugins", {});

			expect(listed).toMatchObject({
				plugins: [
					{
						plugin: GALLERY,
						availableUpdate: {
							version: "2.0.0",
							digest: sha256Of(galleryOf("2.0.0")),
						},
					},
				],
			});
		});

		test("leave the update check working with the SemVer offer as update", async () => {
			const instance = await startWithGalleryInstalled();
			offerGallery(instance, ["1.0.0", "nightly", "2.0.0"]);
			await storeGalleryOffers(instance, ["1.0.0", "nightly", "2.0.0"]);

			const checked = await call(instance, "core.checkForUpdates", {});

			expect(checked).toMatchObject({
				sources: [
					{ publisher: "acme", failure: { code: "core.source_invalid" } },
				],
				updates: [
					{
						plugin: GALLERY,
						installedVersion: "1.0.0",
						version: "2.0.0",
						digest: sha256Of(galleryOf("2.0.0")),
					},
				],
			});
		});
	});
});
