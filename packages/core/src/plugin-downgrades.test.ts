import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { pluginSchemaName } from "./plugin-id.ts";
import { restorePluginSnapshots } from "./plugin-snapshot-restores.ts";
import {
	rememberStartedArtifacts,
	takePluginSnapshots,
} from "./plugin-snapshots.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import { listenForActivePluginsChange } from "./testing/installed-plugins.ts";
import {
	type FakeSource,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { tarball } from "./testing/tarballs.ts";

const CHECKED_OPERATIONS = [
	"core.addSource",
	"core.removeSource",
	"core.installPlugin",
	"core.activatePlugin",
	"core.checkForUpdates",
	"core.updatePlugin",
	"core.uninstallPlugin",
	"core.downgradePlugin",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const SOURCE_FILE = "workbench-source.json";

const GALLERY = "acme/gallery";

const MAPS = "acme/maps";

const NOTES = "acme/notes";

const WORKBENCH_VERSION = "2.4.0";

const INSTALLED_AT = new Date("2026-12-01T08:00:00.000Z");

const TAKEN_AT = new Date("2026-12-02T04:00:00.000Z");

const RESTORED_AT = new Date("2026-12-03T04:00:00.000Z");

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
};

type Offer = {
	readonly id: string;
	readonly version: string;
	readonly requires: Readonly<Record<string, string>>;
	readonly bytes: Uint8Array;
};

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function artifactOf(
	plugin: string,
	version: string,
	{
		requires = {},
		workbench,
	}: Pick<ArtifactDescription, "workbench"> & {
		readonly requires?: Readonly<Record<string, string>>;
	} = {},
): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version,
		essential: false,
		requires,
		...(workbench === undefined ? {} : { workbench }),
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${plugin}" } };\n`,
		},
	]);
}

const GALLERY_1 = artifactOf(GALLERY, "1.0.0");

const GALLERY_2 = artifactOf(GALLERY, "2.0.0");

const GALLERY_3 = artifactOf(GALLERY, "3.0.0");

const GALLERY_4 = artifactOf(GALLERY, "4.0.0");

const NOTES_1 = artifactOf(NOTES, "1.0.0", {
	requires: { [GALLERY]: "^2.0.0" },
});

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

function offer({ source }: Instance, offers: readonly Offer[]): void {
	for (const { id, version, bytes } of offers)
		source.serve(`${id.replace("/", "-")}-${version}.tar.gz`, bytes);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: offers.map(({ id, version, requires, bytes }) => ({
				id,
				version,
				requires,
				artifact: {
					url: source.urlOf(`${id.replace("/", "-")}-${version}.tar.gz`).href,
					sha256: sha256Of(bytes),
				},
			})),
			signature: null,
		}),
	);
}

async function installAndActivate(
	{ harness }: Instance,
	plugin: string,
	version: string,
	bytes: Uint8Array,
): Promise<void> {
	await succeeded(
		call(harness, ADMIN, "core.installPlugin", {
			plugin,
			version,
			digest: sha256Of(bytes),
			isFullAccessAcknowledged: true,
		}),
	);
	await succeeded(call(harness, ADMIN, "core.activatePlugin", { plugin }));
	await rememberStartedArtifacts(harness.sql, [
		{ plugin, version, digest: sha256Of(bytes) },
	]);
}

async function startWithGalleryUpdatedBeforeItsSnapshot(): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const rawHarness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		workbenchVersion: WORKBENCH_VERSION,
		now: () => INSTALLED_AT,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: 64 * 1024,
		}),
	});
	stops.push(rawHarness.stop);
	const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const instance = { harness, source };
	offer(instance, [
		{ id: GALLERY, version: "1.0.0", requires: {}, bytes: GALLERY_1 },
	]);
	await succeeded(
		call(harness, ADMIN, "core.addSource", {
			url: source.urlOf(SOURCE_FILE).href,
		}),
	);
	await installAndActivate(instance, GALLERY, "1.0.0", GALLERY_1);
	offer(instance, [
		{ id: GALLERY, version: "2.0.0", requires: {}, bytes: GALLERY_2 },
		{
			id: NOTES,
			version: "1.0.0",
			requires: { [GALLERY]: "^2.0.0" },
			bytes: NOTES_1,
		},
	]);
	await succeeded(call(harness, ADMIN, "core.checkForUpdates", {}));
	await succeeded(
		call(harness, ADMIN, "core.updatePlugin", {
			plugin: GALLERY,
			version: "2.0.0",
			digest: sha256Of(GALLERY_2),
			isFullAccessAcknowledged: true,
		}),
	);
	return instance;
}

async function takeSnapshots({ harness }: Instance): Promise<void> {
	await takePluginSnapshots(harness.sql, {
		now: () => TAKEN_AT,
		logger: recordingLogger(() => TAKEN_AT).logger,
	});
}

async function startGallery(
	{ harness }: Instance,
	version: string,
	bytes: Uint8Array,
): Promise<void> {
	await rememberStartedArtifacts(harness.sql, [
		{ plugin: GALLERY, version, digest: sha256Of(bytes) },
	]);
}

async function startWithGalleryUpdated(): Promise<Instance> {
	const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
	await takeSnapshots(instance);
	await startGallery(instance, "2.0.0", GALLERY_2);
	return instance;
}

async function reinstallAfterUninstallingWithData({
	harness,
}: Instance): Promise<void> {
	await succeeded(
		call(harness, ADMIN, "core.uninstallPlugin", {
			plugin: GALLERY,
			data: "delete",
		}),
	);
	await succeeded(
		call(harness, ADMIN, "core.installPlugin", {
			plugin: GALLERY,
			version: "2.0.0",
			digest: sha256Of(GALLERY_2),
			isFullAccessAcknowledged: true,
		}),
	);
}

async function queueGalleryUpdate(
	instance: Instance,
	version: string,
	bytes: Uint8Array,
): Promise<void> {
	offer(instance, [{ id: GALLERY, version, requires: {}, bytes }]);
	await succeeded(call(instance.harness, ADMIN, "core.checkForUpdates", {}));
	await succeeded(
		call(instance.harness, ADMIN, "core.updatePlugin", {
			plugin: GALLERY,
			version,
			digest: sha256Of(bytes),
			isFullAccessAcknowledged: true,
		}),
	);
}

async function updateGallery(
	instance: Instance,
	version: string,
	bytes: Uint8Array,
): Promise<void> {
	await queueGalleryUpdate(instance, version, bytes);
	await takeSnapshots(instance);
	await startGallery(instance, version, bytes);
}

async function keepSnapshotArtifact(
	{ harness }: Instance,
	version: string,
	artifact: Uint8Array,
): Promise<void> {
	await harness.sql`
		UPDATE core.plugin_snapshots
		SET artifact = ${artifact}, digest = ${sha256Of(artifact)}
		WHERE plugin = ${GALLERY} AND version = ${version}`;
}

function confirmedDowngrade(version: string) {
	return { plugin: GALLERY, version, isDataLossAcknowledged: true };
}

function downgrade(instance: Instance, input: unknown) {
	return call(instance.harness, ADMIN, "core.downgradePlugin", input);
}

const storedRow = z.object({
	version: z.string(),
	digest: z.string(),
	artifact: z.instanceof(Uint8Array),
	active: z.boolean(),
});

async function storedGallery({ harness }: Instance) {
	return z.array(storedRow).parse(
		await harness.sql`
			SELECT version, digest, artifact, active
			FROM core.plugins
			WHERE publisher = 'acme' AND name = 'gallery'`,
	);
}

async function restoreAtNextStart({ harness }: Instance) {
	const { logger, entries } = recordingLogger(() => RESTORED_AT);
	await restorePluginSnapshots(harness.sql, logger);
	return entries.filter(
		({ message }) => message === "plugin snapshot restored",
	);
}

const listedAuditEntries = z.object({
	entries: z.array(z.looseObject({ operation: z.string() })),
});

async function auditEntries({ harness }: Instance): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 1,
			cursor: null,
		}),
	);
}

async function takeSnapshotsWithGalleryDocument(
	instance: Instance,
): Promise<void> {
	const { harness } = instance;
	const workspace = await harness.createWorkspace("Trips", []);
	await harness.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title)
		VALUES (${GALLERY}, 'picture', 'sunset', ${workspace}, 'Sunset')`;
	await harness.sql`
		WITH bound AS (
			INSERT INTO core.collab_documents (plugin, type, id, workspace_id, read_right, edit_right, bound_at)
			VALUES (${GALLERY}, 'picture', 'sunset', ${workspace}, 'acme/gallery.read',
				'acme/gallery.edit', ${INSTALLED_AT})
			RETURNING document_id)
		INSERT INTO core.collab_updates (document_id, content, stored_at)
		SELECT document_id, ${Uint8Array.of(1)}, ${INSTALLED_AT} FROM bound`;
	await takeSnapshots(instance);
	await startGallery(instance, "2.0.0", GALLERY_2);
}

describe("downgrading a plugin", () => {
	test("installs the version of its Snapshot and queues the Snapshot for the next start", async () => {
		const instance = await startWithGalleryUpdated();

		const downgraded = await succeeded(
			downgrade(instance, confirmedDowngrade("1.0.0")),
		);

		expect(downgraded).toEqual({
			plugin: GALLERY,
			version: "1.0.0",
			digest: sha256Of(GALLERY_1),
			replacedVersion: "2.0.0",
			source: {
				publisher: "acme",
				url: instance.source.urlOf(SOURCE_FILE).href,
			},
			takenAt: TAKEN_AT.toISOString(),
		});
		expect(await storedGallery(instance)).toEqual([
			{
				version: "1.0.0",
				digest: sha256Of(GALLERY_1),
				artifact: GALLERY_1,
				active: true,
			},
		]);
		expect(await restoreAtNextStart(instance)).toMatchObject([
			{ plugin: GALLERY, version: "1.0.0", takenAt: TAKEN_AT.toISOString() },
		]);
	});

	test("to the running version of a queued update takes back only the update and keeps the data since the older Snapshot", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await restoreAtNextStart(instance);
		await instance.harness.sql`
			INSERT INTO core.instance_setting_values (setting, value, set_at) VALUES
				('acme/gallery.columns', '5'::jsonb, ${RESTORED_AT})`;
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		const restored = await restoreAtNextStart(instance);
		expect([
			...(await instance.harness.sql`
				SELECT setting, value FROM core.instance_setting_values
				WHERE setting = 'acme/gallery.columns'`),
		]).toEqual([{ setting: "acme/gallery.columns", value: 5 }]);
		expect(restored).toEqual([]);
		expect(await storedGallery(instance)).toEqual([
			{
				version: "1.0.0",
				digest: sha256Of(GALLERY_1),
				artifact: GALLERY_1,
				active: true,
			},
		]);
	});

	test("to the version of an update queued after an earlier downgrade keeps the Snapshot of that downgrade queued", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(await restoreAtNextStart(instance)).toMatchObject([
			{ plugin: GALLERY, version: "1.0.0", takenAt: TAKEN_AT.toISOString() },
		]);
	});

	test("to the running version of a queued update answers with the replaced version and makes no restart pending", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await restoreAtNextStart(instance);
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);
		await succeeded(
			call(instance.harness, ADMIN, "core.deactivatePlugin", {
				plugin: GALLERY,
			}),
		);

		const downgraded = await succeeded(
			downgrade(instance, confirmedDowngrade("1.0.0")),
		);

		expect(downgraded).toMatchObject({
			plugin: GALLERY,
			version: "1.0.0",
			digest: sha256Of(GALLERY_1),
			replacedVersion: "2.0.0",
			takenAt: TAKEN_AT.toISOString(),
		});
		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.getRestartStatus", {}),
			),
		).toEqual({ isRestartPending: false, pendingPlugins: [] });
	});

	test("to the version of an update queued after an earlier downgrade keeps the restart of that downgrade pending", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);
		await succeeded(
			call(instance.harness, ADMIN, "core.deactivatePlugin", {
				plugin: GALLERY,
			}),
		);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.getRestartStatus", {}),
			),
		).toEqual({
			isRestartPending: true,
			pendingPlugins: [{ plugin: GALLERY, isMarkedActive: false }],
		});
	});

	test("to the running version of a queued update ignores the workbench range of the Snapshot's artifact", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await restoreAtNextStart(instance);
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);
		await keepSnapshotArtifact(
			instance,
			"1.0.0",
			artifactOf(GALLERY, "1.0.0", { workbench: "^9.0.0" }),
		);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(await storedGallery(instance)).toMatchObject([
			{ version: "1.0.0", digest: sha256Of(GALLERY_1), artifact: GALLERY_1 },
		]);
	});

	test("to the running version of a queued update ignores migrations its Snapshot names but the Snapshot's artifact lacks", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		await instance.harness.sql`
			INSERT INTO core.migrations (schema_name, migration)
			VALUES (${pluginSchemaName(GALLERY)}, '0001_create_pictures.sql')`;
		await takeSnapshots(instance);
		await succeeded(
			call(instance.harness, ADMIN, "core.uninstallPlugin", {
				plugin: GALLERY,
				data: "keep",
			}),
		);
		offer(instance, [
			{ id: GALLERY, version: "1.0.0", requires: {}, bytes: GALLERY_1 },
		]);
		await installAndActivate(instance, GALLERY, "1.0.0", GALLERY_1);
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(await storedGallery(instance)).toMatchObject([
			{ version: "1.0.0", digest: sha256Of(GALLERY_1), artifact: GALLERY_1 },
		]);
	});

	test("tells the Worker-Prozesse that the active plugins changed", async () => {
		const instance = await startWithGalleryUpdated();
		const change = await listenForActivePluginsChange(instance.harness.sql);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		await change.notified;
		await change.stop();
	});

	test("makes a restart pending until the Snapshot is restored, even for an inactive plugin", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(
			call(instance.harness, ADMIN, "core.deactivatePlugin", {
				plugin: GALLERY,
			}),
		);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.getRestartStatus", {}),
			),
		).toEqual({
			isRestartPending: true,
			pendingPlugins: [{ plugin: GALLERY, isMarkedActive: false }],
		});
	});

	test("shows the versions of the Snapshots older than the installed one, newest first, in the plugin administration", async () => {
		const instance = await startWithGalleryUpdated();
		await updateGallery(instance, "3.0.0", GALLERY_3);
		await updateGallery(instance, "4.0.0", GALLERY_4);
		await succeeded(downgrade(instance, confirmedDowngrade("3.0.0")));

		const listed = await succeeded(
			call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(listed).toMatchObject({
			plugins: [
				{
					plugin: GALLERY,
					version: "3.0.0",
					downgrades: [
						{ version: "2.0.0", takenAt: TAKEN_AT.toISOString() },
						{ version: "1.0.0", takenAt: TAKEN_AT.toISOString() },
					],
				},
			],
		});
	});

	test("offers no downgrade while the deletion of the plugin's data is queued", async () => {
		const instance = await startWithGalleryUpdated();
		await reinstallAfterUninstallingWithData(instance);

		const listed = await succeeded(
			call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(listed).toMatchObject({
			plugins: [{ plugin: GALLERY, version: "2.0.0", downgrades: [] }],
		});
	});

	test("offers no downgrade to a Snapshot whose workbench range the version of the instance misses", async () => {
		const instance = await startWithGalleryUpdated();
		await keepSnapshotArtifact(
			instance,
			"1.0.0",
			artifactOf(GALLERY, "1.0.0", { workbench: "^9.0.0" }),
		);

		const listed = await succeeded(
			call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(listed).toMatchObject({
			plugins: [{ plugin: GALLERY, version: "2.0.0", downgrades: [] }],
		});
	});

	test("goes to a Snapshot whose workbench range the version of the instance meets", async () => {
		const instance = await startWithGalleryUpdated();
		const compatible = artifactOf(GALLERY, "1.0.0", { workbench: "^2.0.0" });
		await keepSnapshotArtifact(instance, "1.0.0", compatible);

		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(await storedGallery(instance)).toMatchObject([
			{ version: "1.0.0", digest: sha256Of(compatible) },
		]);
	});

	test("records an audit entry naming plugin, restored version, its digest and its source", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));

		expect(await auditEntries(instance)).toMatchObject({
			entries: [
				{
					operation: "core.downgradePlugin",
					actor: ADMIN,
					result: "succeeded",
					plugin: {
						plugin: GALLERY,
						version: "1.0.0",
						digest: sha256Of(GALLERY_1),
					},
					source: {
						publisher: "acme",
						url: instance.source.urlOf(SOURCE_FILE).href,
					},
				},
			],
		});
	});

	test("answers with null source and omits source in the audit entry once its source is removed", async () => {
		const instance = await startWithGalleryUpdated();
		instance.source.serve(
			"globex-source.json",
			JSON.stringify({
				format: 1,
				publisher: "globex",
				plugins: [],
				signature: null,
			}),
		);
		await succeeded(
			call(instance.harness, ADMIN, "core.addSource", {
				url: instance.source.urlOf("globex-source.json").href,
			}),
		);
		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		const downgraded = await succeeded(
			downgrade(instance, confirmedDowngrade("1.0.0")),
		);

		expect(downgraded).toMatchObject({
			plugin: GALLERY,
			version: "1.0.0",
			digest: sha256Of(GALLERY_1),
			replacedVersion: "2.0.0",
			source: null,
		});
		const { entries } = listedAuditEntries.parse(await auditEntries(instance));
		expect(entries[0]).toMatchObject({
			operation: "core.downgradePlugin",
			actor: ADMIN,
			result: "succeeded",
			plugin: {
				plugin: GALLERY,
				version: "1.0.0",
				digest: sha256Of(GALLERY_1),
			},
		});
		expect(entries[0]).not.toHaveProperty("source");
	});

	test("of a built-in plugin answers with null source and omits source in the audit entry", async () => {
		const instance = await startWithGalleryUpdated();
		const reference1 = artifactOf("workbench/reference", "1.0.0");
		const reference2 = artifactOf("workbench/reference", "2.0.0");
		await instance.harness.sql`
			INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at, replaced_version, replaced_digest, replaced_artifact)
			VALUES ('workbench', 'reference', '2.0.0', ${sha256Of(reference2)}, 'built_in', true, ${reference2}, ${INSTALLED_AT}, '1.0.0', ${sha256Of(reference1)}, ${reference1})`;
		await rememberStartedArtifacts(instance.harness.sql, [
			{
				plugin: "workbench/reference",
				version: "1.0.0",
				digest: sha256Of(reference1),
			},
		]);
		await takeSnapshots(instance);

		const downgraded = await succeeded(
			downgrade(instance, {
				plugin: "workbench/reference",
				version: "1.0.0",
				isDataLossAcknowledged: true,
			}),
		);

		expect(downgraded).toMatchObject({
			plugin: "workbench/reference",
			version: "1.0.0",
			digest: sha256Of(reference1),
			replacedVersion: "2.0.0",
			source: null,
		});
		const { entries } = listedAuditEntries.parse(await auditEntries(instance));
		expect(entries[0]).toMatchObject({
			operation: "core.downgradePlugin",
			actor: ADMIN,
			result: "succeeded",
			plugin: {
				plugin: "workbench/reference",
				version: "1.0.0",
				digest: sha256Of(reference1),
			},
		});
		expect(entries[0]).not.toHaveProperty("source");
	});

	test("denies a user who is not the instance admin, without changing the plugin", async () => {
		const instance = await startWithGalleryUpdated();

		const result = await call(
			instance.harness,
			ALICE,
			"core.downgradePlugin",
			confirmedDowngrade("1.0.0"),
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
		expect(await auditEntries(instance)).toMatchObject({
			entries: [
				{ operation: "core.downgradePlugin", actor: ALICE, result: "denied" },
			],
		});
	});
});

describe("the confirmation of a downgrade", () => {
	test("is refused without the acknowledgement that the data since the Snapshot is lost", async () => {
		const instance = await startWithGalleryUpdated();

		const result = await downgrade(instance, {
			...confirmedDowngrade("1.0.0"),
			isDataLossAcknowledged: false,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused for a version without a Snapshot", async () => {
		const instance = await startWithGalleryUpdated();

		const result = await downgrade(instance, confirmedDowngrade("1.5.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_snapshot_not_found" },
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused for a version that is not older than the installed one", async () => {
		const instance = await startWithGalleryUpdated();

		const result = await downgrade(instance, confirmedDowngrade("2.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_downgrade_not_older" },
		});
	});

	test("is refused while the deletion of the plugin's data is queued", async () => {
		const instance = await startWithGalleryUpdated();
		await reinstallAfterUninstallingWithData(instance);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_data_deletion_pending" },
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused for a Snapshot naming an applied migration its artifact lacks", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		await instance.harness.sql`
			INSERT INTO core.migrations (schema_name, migration)
			VALUES (${pluginSchemaName(GALLERY)}, '0001_create_pictures.sql')`;
		await takeSnapshots(instance);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_snapshot_not_restorable",
				detail: expect.stringContaining('"0001_create_pictures.sql"'),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused while a view of another plugin depends on the schema of the plugin", async () => {
		const instance = await startWithGalleryUpdated();
		await instance.harness.sql.unsafe(`
			CREATE SCHEMA IF NOT EXISTS plugin_acme__gallery;
			CREATE TABLE plugin_acme__gallery.pictures (id integer PRIMARY KEY);
			CREATE SCHEMA plugin_acme__notes;
			CREATE VIEW plugin_acme__notes.illustrations AS
				SELECT id FROM plugin_acme__gallery.pictures;
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_snapshot_restore_blocked",
				detail: expect.stringContaining("plugin_acme__notes.illustrations"),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is not refused for a view of another plugin on a schema other than the plugin's", async () => {
		const instance = await startWithGalleryUpdated();
		await instance.harness.sql.unsafe(`
			CREATE SCHEMA plugin_acme__maps;
			CREATE TABLE plugin_acme__maps.places (id integer PRIMARY KEY);
			CREATE SCHEMA plugin_acme__notes;
			CREATE VIEW plugin_acme__notes.illustrations AS
				SELECT id FROM plugin_acme__maps.places;
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({ ok: true });
	});

	test("is refused when a core table holding rows of the Snapshot got a NOT NULL column since", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		await instance.harness.sql`
			INSERT INTO core.instance_setting_values (setting, value, set_at)
			VALUES ('acme/gallery.theme', '"dark"', ${INSTALLED_AT})`;
		await takeSnapshots(instance);
		await startGallery(instance, "2.0.0", GALLERY_2);
		await instance.harness.sql.unsafe(`
			ALTER TABLE core.instance_setting_values
				ADD COLUMN set_by text NOT NULL DEFAULT 'core'
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_snapshot_restore_blocked",
				detail: expect.stringContaining(
					'"core.instance_setting_values.set_by"',
				),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused when a column of a core table holding null in a row of the Snapshot became NOT NULL since", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		const workspace = await instance.harness.createWorkspace("Trips", []);
		await instance.harness.sql`
			INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at)
			VALUES ('00000000-0000-4000-8000-000000000001', 'acme/gallery.compress', '{}'::jsonb,
				${workspace}, ${INSTALLED_AT}, ${INSTALLED_AT})`;
		await takeSnapshots(instance);
		await startGallery(instance, "2.0.0", GALLERY_2);
		await instance.harness.sql.unsafe(`
			DELETE FROM core.jobs;
			ALTER TABLE core.jobs ALTER COLUMN due_at SET NOT NULL;
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_snapshot_restore_blocked",
				detail: expect.stringContaining('"core.jobs.due_at"'),
			},
		});
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is not refused when a core table the restore fills by named columns got a NOT NULL column with a default since", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		await takeSnapshotsWithGalleryDocument(instance);
		await instance.harness.sql.unsafe(`
			ALTER TABLE core.collab_documents
				ADD COLUMN is_archived boolean NOT NULL DEFAULT false
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({ ok: true });
		expect(await restoreAtNextStart(instance)).toMatchObject([
			{ plugin: GALLERY, version: "1.0.0" },
		]);
		expect(
			await instance.harness.sql`
				SELECT id, is_archived FROM core.collab_documents`,
		).toEqual([{ id: "sunset", is_archived: false }]);
	});

	test("is refused when a core table the restore fills by named columns got a NOT NULL column without a default since", async () => {
		const instance = await startWithGalleryUpdatedBeforeItsSnapshot();
		await takeSnapshotsWithGalleryDocument(instance);
		await instance.harness.sql.unsafe(`
			ALTER TABLE core.collab_documents ADD COLUMN reviewer text;
			UPDATE core.collab_documents SET reviewer = 'alice';
			ALTER TABLE core.collab_documents ALTER COLUMN reviewer SET NOT NULL;
		`);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_snapshot_restore_blocked",
				detail: expect.stringContaining('"core.collab_documents.reviewer"'),
			},
		});
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused for a Snapshot whose workbench range the version of the instance misses", async () => {
		const instance = await startWithGalleryUpdated();
		await keepSnapshotArtifact(
			instance,
			"1.0.0",
			artifactOf(GALLERY, "1.0.0", { workbench: "^9.0.0" }),
		);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.plugin_incompatible_workbench",
				detail: expect.stringContaining("this instance is 2.4.0"),
			},
		});
		expect(await storedGallery(instance)).toEqual([
			{
				version: "2.0.0",
				digest: sha256Of(GALLERY_2),
				artifact: GALLERY_2,
				active: true,
			},
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});

	test("is refused when taking back a queued update to a version whose artifact has a workbench range the version of the instance misses", async () => {
		const instance = await startWithGalleryUpdated();
		await succeeded(downgrade(instance, confirmedDowngrade("1.0.0")));
		await restoreAtNextStart(instance);
		await queueGalleryUpdate(instance, "2.0.0", GALLERY_2);
		const incompatible = artifactOf(GALLERY, "1.0.0", { workbench: "^9.0.0" });
		await instance.harness.sql`
			UPDATE core.plugins
			SET replaced_artifact = ${incompatible},
				replaced_digest = ${sha256Of(incompatible)}
			WHERE publisher = 'acme' AND name = 'gallery'`;

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.plugin_incompatible_workbench",
				detail: expect.stringContaining("this instance is 2.4.0"),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
	});

	test("is refused for a plugin that is not installed", async () => {
		const instance = await startWithGalleryUpdated();

		const result = await downgrade(instance, {
			...confirmedDowngrade("1.0.0"),
			plugin: MAPS,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_not_installed" },
		});
	});

	test("is refused while an active plugin requires the plugin in a range the older version does not satisfy", async () => {
		const instance = await startWithGalleryUpdated();
		await installAndActivate(instance, NOTES, "1.0.0", NOTES_1);

		const result = await downgrade(instance, confirmedDowngrade("1.0.0"));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_required",
				detail: expect.stringContaining(`"${NOTES}" (^2.0.0)`),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "2.0.0", digest: sha256Of(GALLERY_2) },
		]);
		expect(await restoreAtNextStart(instance)).toEqual([]);
	});
});
