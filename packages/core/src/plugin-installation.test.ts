import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import { MAX_ARTIFACT_ARCHIVE_BYTES } from "./artifact-archive.ts";
import type { ArtifactDescription } from "./artifact-format.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type FakeSource,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { gzippedZeros, type TarEntry, tarball } from "./testing/tarballs.ts";

const WORKBENCH_VERSION = "2.4.0";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const MAX_ARTIFACT_BYTES = 64 * 1024;

const SOURCE_FILE = "workbench-source.json";

const MOVED_SOURCE_FILE = "moved/workbench-source.json";

const GALLERY = "acme/gallery";

const GALLERY_ARTIFACT = "acme-gallery-1.0.0.tar.gz";

const MAPS = "acme/maps";

const MAPS_ARTIFACT = "acme-maps-1.0.0.tar.gz";

const CHARTS = "globex/charts";

const GLOBEX_SOURCE_FILE = "globex/workbench-source.json";

const VALID_CATALOG = {
	messages: { en: { tiles: "Tiles" }, de: { tiles: "Kacheln" } },
	views: [{ id: "tiles", title: "tiles", regions: ["main"] }],
};

type ArtifactOptions = {
	readonly plugin?: string;
	readonly version?: string;
	readonly workbench?: string;
	readonly requires?: Readonly<Record<string, string>>;
	readonly optional?: Readonly<Record<string, string>>;
	readonly catalog?: unknown;
	readonly catalogFile?: string;
	readonly extraEntries?: readonly TarEntry[];
};

function artifactOf(options: ArtifactOptions = {}): Uint8Array<ArrayBuffer> {
	const plugin = options.plugin ?? GALLERY;
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version: options.version ?? "1.0.0",
		essential: false,
		...(options.workbench === undefined
			? {}
			: { workbench: options.workbench }),
		...(options.requires === undefined ? {} : { requires: options.requires }),
		...(options.optional === undefined ? {} : { optional: options.optional }),
		server: "server/plugin.js",
		migrations: [],
		client: {
			entry: "client/index-1a2b.js",
			stylesheet: "client/styles-3c4d.css",
			catalog: "catalog.json",
		},
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${plugin}" } };\n`,
		},
		{ path: "client/index-1a2b.js", content: "export default {};\n" },
		{ path: "client/styles-3c4d.css", content: ".tiles { color: red; }\n" },
		{
			path: "catalog.json",
			content:
				options.catalogFile ?? JSON.stringify(options.catalog ?? VALID_CATALOG),
		},
		...(options.extraEntries ?? []),
	]);
}

type Offer = {
	readonly id: string;
	readonly version: string;
	readonly requires?: Readonly<Record<string, string>>;
	readonly file: string;
	readonly sha256: string;
};

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
};

const CHECKED_OPERATIONS = ["core.installPlugin"];

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

async function startInstance(
	maxArtifactBytes = MAX_ARTIFACT_BYTES,
): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const timer = manualTimer();
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		workbenchVersion: WORKBENCH_VERSION,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: timer.setTimer,
			maxArtifactBytes,
		}),
	});
	stops.push(harness.stop);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return {
		harness: expectingDeclaredErrors(harness, CHECKED_OPERATIONS),
		source,
	};
}

function call(
	harness: OperationHarness,
	actor: Actor,
	operation: string,
	input: unknown,
): Promise<OperationResult> {
	return harness.call({ actor, workspace: null, operation, input });
}

async function succeeded(result: Promise<OperationResult>): Promise<unknown> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(
			`the call failed with ${settled.failure.code}: ${settled.failure.detail}`,
		);
	return settled.output;
}

function serveSource(
	{ source }: Instance,
	publisher: string,
	offers: readonly Offer[],
	path = SOURCE_FILE,
): void {
	source.serve(
		path,
		JSON.stringify({
			format: 1,
			publisher,
			plugins: offers.map(({ id, version, requires, file, sha256 }) => ({
				id,
				version,
				requires: requires ?? {},
				artifact: { url: source.urlOf(file).href, sha256 },
			})),
			signature: null,
		}),
	);
}

async function addSource(instance: Instance, path = SOURCE_FILE) {
	await succeeded(
		call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(path).href,
		}),
	);
}

async function offerGallery(
	instance: Instance,
	bytes: Uint8Array,
	options: { readonly sha256?: string; readonly requires?: Offer["requires"] },
): Promise<string> {
	const sha256 = options.sha256 ?? sha256Of(bytes);
	instance.source.serve(GALLERY_ARTIFACT, bytes);
	serveSource(instance, "acme", [
		{
			id: GALLERY,
			version: "1.0.0",
			file: GALLERY_ARTIFACT,
			sha256,
			...(options.requires === undefined ? {} : { requires: options.requires }),
		},
	]);
	await addSource(instance);
	return sha256;
}

function confirmed(digest: string) {
	return {
		plugin: GALLERY,
		version: "1.0.0",
		digest,
		isFullAccessAcknowledged: true,
	};
}

function install(instance: Instance, digest: string) {
	return call(instance.harness, ADMIN, "core.installPlugin", confirmed(digest));
}

const installedRow = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	source: z.string(),
	active: z.boolean(),
	from_source: z.boolean(),
	artifact: z.instanceof(Uint8Array),
});

async function installedPlugins(harness: OperationHarness) {
	return z.array(installedRow).parse(
		await harness.sql`
			SELECT plugins.publisher || '/' || name AS plugin, version, digest, source, active,
				plugins.source_id = plugin_sources.id AS from_source, artifact
			FROM core.plugins
			LEFT JOIN core.plugin_sources ON plugin_sources.publisher = plugins.publisher
			ORDER BY plugin`,
	);
}

async function auditEntries(harness: OperationHarness): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 10,
			cursor: null,
		}),
	);
}

describe("installing a plugin from a source", () => {
	test("stores the artifact of the confirmed plugin in the instance, inactive and tied to its source", async () => {
		const instance = await startInstance();
		const bytes = artifactOf();
		const digest = await offerGallery(instance, bytes, {});

		const installed = await succeeded(install(instance, digest));

		expect(installed).toEqual({
			plugin: GALLERY,
			version: "1.0.0",
			digest,
			source: {
				publisher: "acme",
				url: instance.source.urlOf(SOURCE_FILE).href,
			},
			missingRequirements: [],
		});
		expect(await installedPlugins(instance.harness)).toEqual([
			{
				plugin: GALLERY,
				version: "1.0.0",
				digest,
				source: "added",
				active: false,
				from_source: true,
				artifact: bytes,
			},
		]);
	});

	test("stores the confirmed version when the source lists the plugin in several versions", async () => {
		const instance = await startInstance();
		const older = artifactOf({ version: "0.9.0" });
		const bytes = artifactOf();
		instance.source.serve("acme-gallery-0.9.0.tar.gz", older);
		instance.source.serve(GALLERY_ARTIFACT, bytes);
		serveSource(instance, "acme", [
			{
				id: GALLERY,
				version: "0.9.0",
				file: "acme-gallery-0.9.0.tar.gz",
				sha256: sha256Of(older),
			},
			{
				id: GALLERY,
				version: "1.0.0",
				file: GALLERY_ARTIFACT,
				sha256: sha256Of(bytes),
			},
		]);
		await addSource(instance);

		await succeeded(install(instance, sha256Of(bytes)));

		expect(await installedPlugins(instance.harness)).toMatchObject([
			{ plugin: GALLERY, version: "1.0.0", artifact: bytes },
		]);
	});

	test("lets the instance admin activate the installed plugin", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		await succeeded(install(instance, digest));

		const activated = await succeeded(
			call(instance.harness, ADMIN, "core.activatePlugin", {
				plugin: GALLERY,
			}),
		);

		expect(activated).toMatchObject({
			plugin: GALLERY,
			isMarkedActive: true,
			isRestartPending: true,
		});
	});

	test("lists the digest of each offered plugin, which the instance admin confirms", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});

		const sources = await succeeded(
			call(instance.harness, ADMIN, "core.listSources", {}),
		);

		expect(sources).toMatchObject({
			sources: [{ plugins: [{ plugin: GALLERY, digest }] }],
		});
	});

	test("records an audit entry naming plugin, version, digest and source", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		await succeeded(install(instance, digest));

		const entries = await auditEntries(instance.harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation: "core.installPlugin",
					actor: ADMIN,
					result: "succeeded",
					plugin: { plugin: GALLERY, version: "1.0.0", digest },
					source: {
						publisher: "acme",
						url: instance.source.urlOf(SOURCE_FILE).href,
					},
				},
				{ operation: "core.addSource" },
			],
		});
	});

	test("denies a user who is not the instance admin, without fetching the artifact or installing anything", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});

		const result = await call(
			instance.harness,
			ALICE,
			"core.installPlugin",
			confirmed(digest),
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(instance.source.requestedPaths()).toEqual([SOURCE_FILE]);
		expect(await installedPlugins(instance.harness)).toEqual([]);
		expect(await auditEntries(instance.harness)).toMatchObject({
			entries: [
				{ operation: "core.installPlugin", actor: ALICE, result: "denied" },
				{ operation: "core.addSource" },
			],
		});
	});
});

describe("the confirmation of an installation", () => {
	test("is refused without the acknowledgement that the plugin sees all data of the instance", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});

		const result = await call(instance.harness, ADMIN, "core.installPlugin", {
			...confirmed(digest),
			isFullAccessAcknowledged: false,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "invalid_input" },
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test.each([
		["a version", { version: "1.0.1" }],
		["a digest", { digest: "f".repeat(64) }],
	])(
		"is refused when it names %s the source no longer offers",
		async (_case, change) => {
			const instance = await startInstance();
			const digest = await offerGallery(instance, artifactOf(), {});

			const result = await call(instance.harness, ADMIN, "core.installPlugin", {
				...confirmed(digest),
				...change,
			});

			expect(result).toMatchObject({
				ok: false,
				failure: { kind: "conflict", code: "core.plugin_offer_changed" },
			});
			expect(instance.source.requestedPaths()).not.toContain(GALLERY_ARTIFACT);
			expect(await installedPlugins(instance.harness)).toEqual([]);
		},
	);

	test("is refused when the URL of the source changes while the artifact downloads", async () => {
		const instance = await startInstance();
		const bytes = artifactOf();
		const digest = await offerGallery(instance, bytes, {});
		serveSource(
			instance,
			"acme",
			[
				{
					id: GALLERY,
					version: "1.0.0",
					file: GALLERY_ARTIFACT,
					sha256: digest,
				},
			],
			MOVED_SOURCE_FILE,
		);
		instance.source.serveAfter(GALLERY_ARTIFACT, bytes, async () => {
			await succeeded(
				call(instance.harness, ADMIN, "core.changeSourceUrl", {
					publisher: "acme",
					url: instance.source.urlOf(MOVED_SOURCE_FILE).href,
				}),
			);
		});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "conflict", code: "core.plugin_offer_changed" },
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("is refused for a plugin the source does not offer", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});

		const result = await call(instance.harness, ADMIN, "core.installPlugin", {
			...confirmed(digest),
			plugin: "acme/unknown",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.plugin_not_offered" },
		});
	});

	test("is refused for a publisher without a source", async () => {
		const instance = await startInstance();

		const result = await call(
			instance.harness,
			ADMIN,
			"core.installPlugin",
			confirmed("a".repeat(64)),
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.source_not_found" },
		});
	});

	test("is refused for a plugin that is already installed", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		await succeeded(install(instance, digest));

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "conflict", code: "core.plugin_already_installed" },
		});
	});
});

describe("the checks of an artifact", () => {
	test("reject an artifact whose bytes do not match the digest of the source", async () => {
		const instance = await startInstance();
		const sha256 = "f".repeat(64);
		await offerGallery(instance, artifactOf(), { sha256 });

		const result = await install(instance, sha256);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_digest_mismatch" },
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("reject an artifact larger than the configured limit", async () => {
		const instance = await startInstance();
		const bytes = crypto.getRandomValues(
			new Uint8Array(MAX_ARTIFACT_BYTES + 1),
		);
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_too_large",
				detail: expect.stringContaining(String(MAX_ARTIFACT_BYTES)),
			},
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("reject an artifact that never ends, once it passes the configured limit", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		instance.source.serveEndlessly(GALLERY_ARTIFACT);

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_too_large" },
		});
	});

	test("reject an artifact the source does not serve", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		instance.source.answerWithServerError(GALLERY_ARTIFACT);

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_server_error" },
		});
	});

	test("reject an artifact that redirects more than 5 times as not served", async () => {
		const instance = await startInstance();
		const bytes = artifactOf();
		const digest = await offerGallery(instance, bytes, {});
		instance.source.serve("hop-6", bytes);
		instance.source.redirect(GALLERY_ARTIFACT, instance.source.urlOf("hop-1"));
		for (const hop of [1, 2, 3, 4, 5])
			instance.source.redirect(
				`hop-${hop}`,
				instance.source.urlOf(`hop-${hop + 1}`),
			);

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_not_served",
				detail: expect.stringContaining("redirects more than 5 times"),
			},
		});
	});

	test("reject an artifact that redirects to another scheme than HTTP or HTTPS as not served", async () => {
		const instance = await startInstance();
		const digest = await offerGallery(instance, artifactOf(), {});
		instance.source.redirect(GALLERY_ARTIFACT, new URL("file:///etc/passwd"));

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_not_served",
				detail: expect.stringContaining("not an HTTP or HTTPS URL"),
			},
		});
	});

	test("reject an artifact that redirects to a URL with credentials as not served", async () => {
		const instance = await startInstance();
		const bytes = artifactOf();
		const digest = await offerGallery(instance, bytes, {});
		const credentialed = instance.source.urlOf("secret-target");
		credentialed.username = "acme";
		credentialed.password = "s3cr3t";
		instance.source.serve("secret-target", bytes);
		instance.source.redirect(GALLERY_ARTIFACT, credentialed);

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_not_served",
				detail: expect.stringContaining("redirects to a URL with credentials"),
			},
		});
		expect(JSON.stringify(result)).not.toContain("s3cr3t");
		expect(instance.source.requestedPaths()).not.toContain("secret-target");
	});

	test.each<[string, TarEntry, string]>([
		[
			"with ..",
			{ path: "client/../../escape.js", content: "x" },
			'the artifact is unsafe: the path "client/../../escape.js" has an empty, . or .. segment',
		],
		[
			"absolute",
			{ path: "/etc/escape.js", content: "x" },
			'the artifact is unsafe: the path "/etc/escape.js" is absolute',
		],
		[
			"absolute with a drive",
			{ path: "C:/escape.js", content: "x" },
			'the artifact is unsafe: the path "C:/escape.js" is absolute',
		],
		[
			"of a symlink",
			{ path: "client/link.js", type: "2", linkTarget: "/etc/passwd" },
			'the artifact is unsafe: the entry "client/link.js" is a symlink',
		],
	])(
		"reject an artifact with a path outside its directory, %s",
		async (_case, entry, detail) => {
			const instance = await startInstance();
			const bytes = artifactOf({ extraEntries: [entry] });
			const digest = await offerGallery(instance, bytes, {});

			const result = await install(instance, digest);

			expect(result).toMatchObject({
				ok: false,
				failure: {
					kind: "rejected",
					code: "core.artifact_unsafe_path",
					detail,
				},
			});
			expect(await installedPlugins(instance.harness)).toEqual([]);
		},
	);

	test("reject an artifact whose catalog violates its schema", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ catalog: { views: [{ id: 1 }] } });
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_catalog_invalid" },
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("reject an artifact whose catalog is no JSON", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ catalogFile: "{ views: [" });
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_catalog_invalid" },
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("reject an artifact whose manifest names another plugin than the source", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ plugin: "acme/maps" });
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_name_mismatch",
				detail: expect.stringContaining(MAPS),
			},
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("reject an artifact whose manifest names another version than the source", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ version: "2.0.0" });
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_version_mismatch" },
		});
	});

	test("reject an artifact that is no archive", async () => {
		const instance = await startInstance();
		const bytes = new TextEncoder().encode("not an archive");
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.artifact_invalid" },
		});
	});

	test("reject an artifact that decompresses to more than 128 MiB as too large", async () => {
		const instance = await startInstance(256 * 1024);
		const bomb = gzippedZeros(MAX_ARTIFACT_ARCHIVE_BYTES + 1);
		const digest = await offerGallery(instance, bomb, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_too_large",
				detail: expect.stringContaining(String(MAX_ARTIFACT_ARCHIVE_BYTES)),
			},
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});
});

describe("the workbench range of an installation", () => {
	test("rejects a plugin whose workbench range the version of the instance misses, installing nothing", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ workbench: "^3.0.0" });
		const digest = await offerGallery(instance, bytes, {});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.plugin_incompatible_workbench",
				detail: expect.stringContaining("this instance is 2.4.0"),
			},
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("installs a plugin whose workbench range the version of the instance meets", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ workbench: "^2.0.0" });
		const digest = await offerGallery(instance, bytes, {});

		await succeeded(install(instance, digest));

		expect(
			(await installedPlugins(instance.harness)).map(({ plugin }) => plugin),
		).toEqual([GALLERY]);
	});
});

describe("the optional plugins of an installation", () => {
	test("are not demanded, even when no source offers them", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ optional: { [MAPS]: "^1.0.0" } });
		const digest = await offerGallery(instance, bytes, {});

		const installed = await succeeded(install(instance, digest));

		expect(installed).toMatchObject({ missingRequirements: [] });
	});
});

describe("the required plugins of an installation", () => {
	test("are named when they are missing but offered by a source, and installed only by the instance admin", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ requires: { [MAPS]: "^1.0.0" } });
		instance.source.serve(GALLERY_ARTIFACT, bytes);
		serveSource(instance, "acme", [
			{
				id: GALLERY,
				version: "1.0.0",
				requires: { [MAPS]: "^1.0.0" },
				file: GALLERY_ARTIFACT,
				sha256: sha256Of(bytes),
			},
			{
				id: MAPS,
				version: "1.0.0",
				file: MAPS_ARTIFACT,
				sha256: "b".repeat(64),
			},
		]);
		await addSource(instance);

		const installed = await succeeded(install(instance, sha256Of(bytes)));

		expect(installed).toMatchObject({
			missingRequirements: [{ plugin: MAPS, range: "^1.0.0" }],
		});
		expect(
			(await installedPlugins(instance.harness)).map(({ plugin }) => plugin),
		).toEqual([GALLERY]);
		expect(instance.source.requestedPaths()).not.toContain(MAPS_ARTIFACT);
	});

	test("are named when they are missing but offered by the source of another publisher", async () => {
		const instance = await startInstance();
		serveSource(
			instance,
			"globex",
			[
				{
					id: CHARTS,
					version: "2.1.0",
					file: "globex-charts-2.1.0.tar.gz",
					sha256: "c".repeat(64),
				},
			],
			GLOBEX_SOURCE_FILE,
		);
		await addSource(instance, GLOBEX_SOURCE_FILE);
		const bytes = artifactOf({ requires: { [CHARTS]: "^2.0.0" } });
		const digest = await offerGallery(instance, bytes, {
			requires: { [CHARTS]: "^2.0.0" },
		});

		const installed = await succeeded(install(instance, digest));

		expect(installed).toMatchObject({
			missingRequirements: [{ plugin: CHARTS, range: "^2.0.0" }],
		});
	});

	test("are met by a plugin installed in a matching version", async () => {
		const instance = await startInstance();
		const maps = artifactOf({ plugin: MAPS });
		const gallery = artifactOf({ requires: { [MAPS]: "^1.0.0" } });
		instance.source.serve(MAPS_ARTIFACT, maps);
		instance.source.serve(GALLERY_ARTIFACT, gallery);
		serveSource(instance, "acme", [
			{
				id: GALLERY,
				version: "1.0.0",
				requires: { [MAPS]: "^1.0.0" },
				file: GALLERY_ARTIFACT,
				sha256: sha256Of(gallery),
			},
			{
				id: MAPS,
				version: "1.0.0",
				file: MAPS_ARTIFACT,
				sha256: sha256Of(maps),
			},
		]);
		await addSource(instance);
		await succeeded(
			call(instance.harness, ADMIN, "core.installPlugin", {
				...confirmed(sha256Of(maps)),
				plugin: MAPS,
			}),
		);

		const installed = await succeeded(install(instance, sha256Of(gallery)));

		expect(installed).toMatchObject({ missingRequirements: [] });
	});

	test("make the plugin not installable while one of them is neither installed nor offered by any source", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({
			requires: { [MAPS]: "^1.0.0", "globex/charts": "^2.0.0" },
		});
		const digest = await offerGallery(instance, bytes, {
			requires: { [MAPS]: "^1.0.0", "globex/charts": "^2.0.0" },
		});

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.plugin_requirements_unavailable",
				detail: expect.stringMatching(
					/globex\/charts.*acme\/maps|acme\/maps.*globex\/charts/,
				),
			},
		});
		expect(await installedPlugins(instance.harness)).toEqual([]);
	});

	test("count as unavailable when every source offers them only in a version outside the range", async () => {
		const instance = await startInstance();
		const bytes = artifactOf({ requires: { [MAPS]: "^2.0.0" } });
		instance.source.serve(GALLERY_ARTIFACT, bytes);
		serveSource(instance, "acme", [
			{
				id: GALLERY,
				version: "1.0.0",
				requires: { [MAPS]: "^2.0.0" },
				file: GALLERY_ARTIFACT,
				sha256: sha256Of(bytes),
			},
			{
				id: MAPS,
				version: "1.0.0",
				file: MAPS_ARTIFACT,
				sha256: "b".repeat(64),
			},
		]);
		await addSource(instance);

		const result = await install(instance, sha256Of(bytes));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_requirements_unavailable" },
		});
	});
});

describe("installing a plugin from a private source", () => {
	const TOKEN = "s3cr3t-token-of-acme";

	async function offerGalleryPrivately(
		instance: Instance,
		bytes: Uint8Array,
	): Promise<string> {
		instance.source.requireToken(TOKEN);
		instance.source.serve(GALLERY_ARTIFACT, bytes);
		serveSource(instance, "acme", [
			{
				id: GALLERY,
				version: "1.0.0",
				file: GALLERY_ARTIFACT,
				sha256: sha256Of(bytes),
			},
		]);
		await succeeded(
			call(instance.harness, ADMIN, "core.addPrivateSource", {
				url: instance.source.urlOf(SOURCE_FILE).href,
				token: TOKEN,
			}),
		);
		return sha256Of(bytes);
	}

	test("stores the artifact it fetched with the token of the source", async () => {
		const instance = await startInstance();
		const bytes = artifactOf();
		const digest = await offerGalleryPrivately(instance, bytes);

		await succeeded(install(instance, digest));

		expect(await installedPlugins(instance.harness)).toMatchObject([
			{ plugin: GALLERY, version: "1.0.0", digest, artifact: bytes },
		]);
		expect(instance.source.authorizationsOf(GALLERY_ARTIFACT)).toEqual([
			`Bearer ${TOKEN}`,
		]);
	});

	test("fetches an artifact on another host without the token of the source", async () => {
		const instance = await startInstance();
		const foreign = startFakeSource();
		stops.push(foreign.stop);
		const bytes = artifactOf();
		const digest = await offerGalleryPrivately(instance, bytes);
		foreign.serve(GALLERY_ARTIFACT, bytes);
		instance.source.redirect(GALLERY_ARTIFACT, foreign.urlOf(GALLERY_ARTIFACT));

		await succeeded(install(instance, digest));

		expect(foreign.authorizationsOf(GALLERY_ARTIFACT)).toEqual([null]);
	});

	test("is rejected as not served without a request when the token of the source cannot be opened", async () => {
		const instance = await startInstance();
		const digest = await offerGalleryPrivately(instance, artifactOf());
		await instance.harness.sql`
			UPDATE core.secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 255)
			WHERE scope = 'instance' AND name = 'core.source.acme'`;
		const requestedBefore = instance.source.requestedPaths().length;

		const result = await install(instance, digest);

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.source_not_served",
				detail: `the token of the source at ${instance.source.urlOf(SOURCE_FILE).href} cannot be opened with the SECRETS_KEY of the instance`,
			},
		});
		expect(instance.source.requestedPaths()).toHaveLength(requestedBefore);
	});
});
