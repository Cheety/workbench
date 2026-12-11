import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Actor,
	actorId,
	DATABASE_CAPABILITY,
	definePlugin,
} from "@workbench/sdk";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import { installBuiltInPluginsOnFirstStart } from "./installed-plugins.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import {
	deleteDataOfUninstalledPlugins,
	pluginsWithDataDeletion,
} from "./plugin-data-deletions.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import { listenForActivePluginsChange } from "./testing/installed-plugins.ts";
import {
	type FakeSource,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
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
	"core.previewPluginUninstallation",
	"core.uninstallPlugin",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const GALLERY = "acme/gallery";

const GALLERY_SCHEMA = "plugin_acme__gallery";

const GALLERY_ARTIFACT = "acme-gallery-1.0.0.tar.gz";

const NOTES = "acme/notes";

const GALLERY_PRO = "acme/gallery-pro";

const NOTES_SCHEMA = "plugin_acme__notes";

const BOARD = "acme/board";

const WORKBENCH_REFERENCE = "workbench/reference";

const SOURCE_FILE = "workbench-source.json";

const MAX_ARTIFACT_BYTES = 64 * 1024;

const SET_AT = new Date("2026-11-20T08:00:00.000Z");

const INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

const GALLERY_PACKAGE: PluginPackage = {
	packageName: "@acme/plugin-gallery",
	pluginId: GALLERY,
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: GALLERY, capabilities: [DATABASE_CAPABILITY] },
		}),
	loadMigrations: async () => [
		{
			name: "0001_create_pictures.sql",
			sql: "CREATE TABLE pictures (id text PRIMARY KEY);",
		},
	],
};

function artifactOf(
	plugin: string,
	requires: Readonly<Record<string, string>>,
): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version: "1.0.0",
		essential: false,
		requires,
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

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
	readonly workspace: string;
	readonly digest: string;
};

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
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

function installGallery(instance: {
	readonly harness: OperationHarness;
	readonly digest: string;
}) {
	return call(instance.harness, ADMIN, "core.installPlugin", {
		plugin: GALLERY,
		version: "1.0.0",
		digest: instance.digest,
		isFullAccessAcknowledged: true,
	});
}

type BuiltInSetup =
	| { readonly kind: "none" }
	| { readonly kind: "reference"; readonly sourcesDirectory: string };

async function writeBuiltInReferenceSource(): Promise<{
	readonly sourcesDirectory: string;
	readonly referenceDigest: string;
}> {
	const sourcesDirectory = await mkdtemp(join(tmpdir(), "workbench-built-in-"));
	stops.push(() => rm(sourcesDirectory, { recursive: true, force: true }));
	const directory = join(sourcesDirectory, "workbench");
	await mkdir(directory, { recursive: true });
	const bytes = artifactOf(WORKBENCH_REFERENCE, {});
	const referenceDigest = sha256Of(bytes);
	const fileName = "workbench-reference-1.0.0.tar.gz";
	await Bun.write(join(directory, fileName), bytes);
	await writeFile(
		join(directory, "workbench-source.json"),
		JSON.stringify({
			format: 1,
			publisher: "workbench",
			plugins: [
				{
					id: WORKBENCH_REFERENCE,
					version: "1.0.0",
					artifact: {
						url: `https://built-in.workbench.invalid/workbench/${fileName}`,
						sha256: referenceDigest,
					},
				},
			],
			signature: null,
		}),
	);
	return { sourcesDirectory, referenceDigest };
}

async function startInstanceWith(builtIn: BuiltInSetup): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const rawHarness = await startOperationHarness({
		plugins: [GALLERY_PACKAGE],
		instanceAdmins: [ADMIN],
		connections: 2,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: MAX_ARTIFACT_BYTES,
		}),
	});
	stops.push(rawHarness.stop);
	if (builtIn.kind === "reference")
		await installBuiltInPluginsOnFirstStart(rawHarness.sql, {
			sourcesDirectory: builtIn.sourcesDirectory,
			now: () => INSTALLED_AT,
			logger: recordingLogger(() => INSTALLED_AT).logger,
		});
	const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await harness.createWorkspace("Pictures", [
		{ actor: ALICE, role: "owner" },
	]);
	const bytes = artifactOf(GALLERY, {});
	const digest = sha256Of(bytes);
	source.serve(GALLERY_ARTIFACT, bytes);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: [
				{
					id: GALLERY,
					version: "1.0.0",
					requires: {},
					artifact: {
						url: source.urlOf(GALLERY_ARTIFACT).href,
						sha256: digest,
					},
				},
			],
			signature: null,
		}),
	);
	await succeeded(
		call(harness, ADMIN, "core.addSource", {
			url: source.urlOf(SOURCE_FILE).href,
		}),
	);
	const instance = { harness, source, workspace, digest };
	await succeeded(installGallery(instance));
	await succeeded(
		call(harness, ADMIN, "core.activatePlugin", { plugin: GALLERY }),
	);
	return instance;
}

async function startInstance(): Promise<Instance> {
	return startInstanceWith({ kind: "none" });
}

async function startInstanceWithBuiltInReference(): Promise<
	Instance & { readonly referenceDigest: string }
> {
	const { sourcesDirectory, referenceDigest } =
		await writeBuiltInReferenceSource();
	const instance = await startInstanceWith({
		kind: "reference",
		sourcesDirectory,
	});
	return { ...instance, referenceDigest };
}

async function storeDataOfGalleryAndNotes({
	harness,
	workspace,
}: Instance): Promise<void> {
	await harness.sql`INSERT INTO plugin_acme__gallery.pictures (id) VALUES ('sunset')`;
	await harness.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			(${GALLERY}, 'picture', 'sunset', ${workspace}, 'Sunset'),
			(${GALLERY}, 'picture', 'dawn', ${workspace}, 'Dawn'),
			(${NOTES}, 'note', 'trip', ${workspace}, 'Trip'),
			(${NOTES}, 'note', 'plan', ${workspace}, 'Plan'),
			(${GALLERY_PRO}, 'album', 'summer', ${workspace}, 'Summer'),
			(${GALLERY_PRO}, 'album', 'winter', ${workspace}, 'Winter')`;
	await harness.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id) VALUES
			(${workspace}, ${GALLERY}, 'picture', 'sunset', 'acme/gallery.similar-to', ${GALLERY}, 'picture', 'dawn'),
			(${workspace}, ${NOTES}, 'note', 'trip', 'acme/notes.illustrated-by', ${GALLERY}, 'picture', 'sunset'),
			(${workspace}, ${GALLERY}, 'picture', 'dawn', 'acme/gallery.shown-in', ${NOTES}, 'note', 'trip'),
			(${workspace}, ${NOTES}, 'note', 'plan', 'acme/notes.pinned-to', ${GALLERY}, 'picture', 'dawn'),
			(${workspace}, ${NOTES}, 'note', 'plan', 'acme/notes.follows', ${NOTES}, 'note', 'trip'),
			(${workspace}, ${NOTES}, 'note', 'trip', 'acme/gallery.similar-to', ${NOTES}, 'note', 'plan'),
			(${workspace}, ${GALLERY_PRO}, 'album', 'summer', 'acme/gallery-pro.follows', ${GALLERY_PRO}, 'album', 'winter')`;
	const [event] = z.tuple([z.object({ id: z.string() })]).parse(
		await harness.sql`
				INSERT INTO core.events (id, name, version, occurred_at, workspace_id, payload)
				VALUES (gen_random_uuid(), 'acme/notes.noteWritten', 1, ${SET_AT}, ${workspace}, '{}'::jsonb)
				RETURNING id`,
	);
	await harness.sql`
		INSERT INTO core.event_deliveries (event_id, event_sequence, subscriber, next_attempt_at)
		SELECT id, sequence, subscriber, ${SET_AT}
		FROM core.events, unnest(${[GALLERY, NOTES, GALLERY_PRO, "core"]}::text[]) AS subscriber
		WHERE id = ${event.id}`;
	await harness.sql`
		INSERT INTO core.override_approvals (kind, target, plugin, approved_at) VALUES
			('view', 'acme/notes.overview', ${GALLERY}, ${SET_AT}),
			('view', 'acme/gallery.overview', ${NOTES}, ${SET_AT}),
			('command', 'acme/notes.archive', ${GALLERY_PRO}, ${SET_AT})`;
	await harness.sql`
		INSERT INTO core.shortcuts (actor_kind, actor_id, command, shortcut, set_at) VALUES
			('user', ${ALICE.id}, 'acme/gallery.openPicture', 'Alt+Shift+1', ${SET_AT}),
			('user', ${ALICE.id}, 'acme/notes.openNote', 'Alt+Shift+2', ${SET_AT}),
			('user', ${ALICE.id}, 'acme/gallery-pro.openAlbum', 'Alt+Shift+3', ${SET_AT}),
			('user', ${ALICE.id}, 'core.openSettings', 'Alt+Shift+4', ${SET_AT})`;
	for (const plugin of [GALLERY, NOTES, GALLERY_PRO]) {
		const setting = `${plugin}.pageSize`;
		await harness.sql`INSERT INTO core.instance_setting_values (setting, value, set_at) VALUES (${setting}, '20'::jsonb, ${SET_AT})`;
		await harness.sql`INSERT INTO core.workspace_setting_values (workspace_id, setting, value, set_at) VALUES (${workspace}, ${setting}, '30'::jsonb, ${SET_AT})`;
		await harness.sql`INSERT INTO core.user_setting_values (actor_kind, actor_id, setting, value, set_at) VALUES ('user', ${ALICE.id}, ${setting}, '40'::jsonb, ${SET_AT})`;
		await harness.sql`INSERT INTO core.setting_locks (setting, locked_at) VALUES (${setting}, ${SET_AT})`;
		await harness.sql`
			INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at)
			VALUES (gen_random_uuid(), ${`${plugin}.compress`}, '{}'::jsonb, ${workspace}, ${SET_AT}, ${SET_AT})`;
	}
}

const countRow = z.tuple([z.object({ count: z.coerce.number() })]);

async function rowsOf(
	harness: OperationHarness,
	plugin: string,
): Promise<Readonly<Record<string, number>>> {
	const prefix = `${plugin}.`;
	const counted = async (query: Promise<unknown>) =>
		countRow.parse(await query)[0].count;
	return {
		objects: await counted(
			harness.sql`SELECT count(*) FROM core.objects WHERE plugin = ${plugin}`,
		),
		links: await counted(
			harness.sql`SELECT count(*) FROM core.links WHERE from_plugin = ${plugin} OR to_plugin = ${plugin} OR starts_with(link_type, ${prefix})`,
		),
		instanceSettings: await counted(
			harness.sql`SELECT count(*) FROM core.instance_setting_values WHERE starts_with(setting, ${prefix})`,
		),
		workspaceSettings: await counted(
			harness.sql`SELECT count(*) FROM core.workspace_setting_values WHERE starts_with(setting, ${prefix})`,
		),
		userSettings: await counted(
			harness.sql`SELECT count(*) FROM core.user_setting_values WHERE starts_with(setting, ${prefix})`,
		),
		settingLocks: await counted(
			harness.sql`SELECT count(*) FROM core.setting_locks WHERE starts_with(setting, ${prefix})`,
		),
		jobs: await counted(
			harness.sql`SELECT count(*) FROM core.jobs WHERE starts_with(name, ${prefix})`,
		),
		eventDeliveries: await counted(
			harness.sql`SELECT count(*) FROM core.event_deliveries WHERE subscriber = ${plugin}`,
		),
		overrideApprovals: await counted(
			harness.sql`SELECT count(*) FROM core.override_approvals WHERE plugin = ${plugin}`,
		),
		shortcuts: await counted(
			harness.sql`SELECT count(*) FROM core.shortcuts WHERE starts_with(command, ${prefix})`,
		),
	};
}

const NO_ROWS = {
	objects: 0,
	links: 0,
	instanceSettings: 0,
	workspaceSettings: 0,
	userSettings: 0,
	settingLocks: 0,
	jobs: 0,
	eventDeliveries: 0,
	overrideApprovals: 0,
	shortcuts: 0,
};

const NO_SCHEMA = { schemas: 0, pictures: 0, migrations: 0 };

const MIGRATED_SCHEMA = { schemas: 1, pictures: 1, migrations: 1 };

async function schemaOfGallery(harness: OperationHarness) {
	const [found] = z
		.tuple([
			z.object({
				schemas: z.coerce.number(),
				pictures: z.coerce.number(),
				migrations: z.coerce.number(),
			}),
		])
		.parse(
			await harness.sql`
				SELECT
					(SELECT count(*) FROM pg_namespace WHERE nspname = ${GALLERY_SCHEMA}) AS schemas,
					(SELECT count(*) FROM information_schema.tables WHERE table_schema = ${GALLERY_SCHEMA}) AS pictures,
					(SELECT count(*) FROM core.migrations WHERE schema_name = ${GALLERY_SCHEMA}) AS migrations`,
		);
	return found;
}

async function installedPluginIds(harness: OperationHarness) {
	return z
		.array(z.object({ plugin: z.string() }))
		.parse(
			await harness.sql`SELECT publisher || '/' || name AS plugin FROM core.plugins ORDER BY 1`,
		)
		.map(({ plugin }) => plugin);
}

function uninstall(
	{ harness }: Instance,
	data: "keep" | "delete",
	actor: Actor = ADMIN,
) {
	return call(harness, actor, "core.uninstallPlugin", {
		plugin: GALLERY,
		data,
	});
}

async function startAgain({ harness }: Instance) {
	const { logger, entries } = recordingLogger();
	await deleteDataOfUninstalledPlugins(harness.sql, logger);
	return entries;
}

describe("uninstalling a plugin with its data", () => {
	test("removes it and, at the next start, its schema and its rows in the object register, links, settings, jobs, event deliveries, override approvals and shortcuts", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		await succeeded(uninstall(instance, "delete"));
		await startAgain(instance);

		expect(await installedPluginIds(instance.harness)).toEqual([]);
		expect(await schemaOfGallery(instance.harness)).toEqual(NO_SCHEMA);
		expect(await rowsOf(instance.harness, GALLERY)).toEqual(NO_ROWS);
	});

	test("tells the Worker-Prozesse that the installed plugins changed", async () => {
		const instance = await startInstance();
		const change = await listenForActivePluginsChange(instance.harness.sql);

		await succeeded(uninstall(instance, "delete"));

		await change.notified;
		await change.stop();
	});

	test("leaves the data of other plugins", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		await succeeded(uninstall(instance, "delete"));
		await startAgain(instance);

		expect(await rowsOf(instance.harness, NOTES)).toEqual({
			objects: 2,
			links: 1,
			instanceSettings: 1,
			workspaceSettings: 1,
			userSettings: 1,
			settingLocks: 1,
			jobs: 1,
			eventDeliveries: 1,
			overrideApprovals: 1,
			shortcuts: 1,
		});
	});

	test("leaves the data of a plugin whose ID begins with its ID, and of core", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		await succeeded(uninstall(instance, "delete"));
		await startAgain(instance);

		expect(await rowsOf(instance.harness, GALLERY_PRO)).toEqual({
			objects: 2,
			links: 1,
			instanceSettings: 1,
			workspaceSettings: 1,
			userSettings: 1,
			settingLocks: 1,
			jobs: 1,
			eventDeliveries: 1,
			overrideApprovals: 1,
			shortcuts: 1,
		});
		expect(await rowsOf(instance.harness, "core")).toMatchObject({
			eventDeliveries: 1,
			shortcuts: 1,
		});
	});

	test("keeps the data while the instance runs, until the next start", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		const uninstalled = await succeeded(uninstall(instance, "delete"));

		expect(uninstalled).toEqual({
			plugin: GALLERY,
			version: "1.0.0",
			digest: instance.digest,
			source: {
				publisher: "acme",
				url: instance.source.urlOf(SOURCE_FILE).href,
			},
			data: "deleted",
			isRestartPending: true,
		});
		expect(await schemaOfGallery(instance.harness)).toEqual(MIGRATED_SCHEMA);
		expect((await rowsOf(instance.harness, GALLERY)).objects).toBe(2);
	});

	test("logs the deletion at the next start, and deletes nothing at the start after", async () => {
		const instance = await startInstance();
		await succeeded(uninstall(instance, "delete"));

		const first = await startAgain(instance);
		const second = await startAgain(instance);

		expect(first).toEqual([
			expect.objectContaining({
				level: "info",
				message: "plugin data deleted",
				plugin: GALLERY,
			}),
		]);
		expect(second).toEqual([]);
	});

	test("lets a new installation of the same ID start without the old data", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);
		await succeeded(uninstall(instance, "delete"));

		await succeeded(installGallery(instance));
		await startAgain(instance);

		expect(await installedPluginIds(instance.harness)).toEqual([GALLERY]);
		expect(await schemaOfGallery(instance.harness)).toEqual(NO_SCHEMA);
		expect(await rowsOf(instance.harness, GALLERY)).toEqual(NO_ROWS);
	});
});

async function createSchemaOfNotes(
	{ harness }: Instance,
	statement: string,
): Promise<void> {
	await harness.sql.unsafe(`
		CREATE TYPE plugin_acme__gallery.format AS ENUM ('jpeg');
		CREATE SCHEMA plugin_acme__notes;
		CREATE TABLE plugin_acme__notes.notes (id text PRIMARY KEY);
		${statement};`);
}

async function objectsOfNotesSchema(harness: OperationHarness) {
	return z
		.array(z.object({ object: z.string() }))
		.parse(
			await harness.sql`
				SELECT table_name || '.' || column_name AS object
				FROM information_schema.columns WHERE table_schema = ${NOTES_SCHEMA}
				UNION ALL
				SELECT constraint_name FROM information_schema.table_constraints
				WHERE constraint_schema = ${NOTES_SCHEMA} AND constraint_type = 'FOREIGN KEY'
				ORDER BY 1`,
		)
		.map(({ object }) => object);
}

describe("deleting the data of a plugin whose schema another schema depends on", () => {
	test.each([
		[
			"a view",
			"CREATE VIEW plugin_acme__notes.pictures AS SELECT id FROM plugin_acme__gallery.pictures",
			"rule _RETURN on view plugin_acme__notes.pictures",
		],
		[
			"a column of one of its types",
			"CREATE TABLE plugin_acme__notes.attachments (id text, format plugin_acme__gallery.format)",
			"column format of table plugin_acme__notes.attachments",
		],
		[
			"a foreign key",
			"CREATE TABLE plugin_acme__notes.illustrations (picture text REFERENCES plugin_acme__gallery.pictures)",
			"constraint illustrations_picture_fkey on table plugin_acme__notes.illustrations",
		],
	])(
		"fails the start, naming %s in the other schema, and keeps both schemas and the deletion queued",
		async (_dependent, statement, described) => {
			const instance = await startInstance();
			await storeDataOfGalleryAndNotes(instance);
			await createSchemaOfNotes(instance, statement);
			const notesBefore = await objectsOfNotesSchema(instance.harness);
			await succeeded(uninstall(instance, "delete"));

			const started = startAgain(instance);

			await expect(started).rejects.toMatchObject({
				name: "PluginSchemaDependedOnError",
				plugin: GALLERY,
				dependents: [described],
			});
			expect(await pluginsWithDataDeletion(instance.harness.sql)).toEqual([
				GALLERY,
			]);
			expect(await schemaOfGallery(instance.harness)).toEqual(MIGRATED_SCHEMA);
			expect((await rowsOf(instance.harness, GALLERY)).objects).toBe(2);
			expect(await objectsOfNotesSchema(instance.harness)).toEqual(notesBefore);
		},
	);

	test("drops its schema while only objects inside it depend on each other, even with a foreign key to core", async () => {
		const instance = await startInstance();
		await instance.harness.sql.unsafe(`
			CREATE TYPE plugin_acme__gallery.format AS ENUM ('jpeg');
			CREATE TABLE plugin_acme__gallery.prints (
				picture text REFERENCES plugin_acme__gallery.pictures,
				format plugin_acme__gallery.format DEFAULT 'jpeg',
				workspace_id uuid REFERENCES core.workspaces (id)
			);
			CREATE VIEW plugin_acme__gallery.printed AS SELECT picture FROM plugin_acme__gallery.prints;
			CREATE SCHEMA plugin_acme__notes;
			CREATE TABLE plugin_acme__notes.notes (id text PRIMARY KEY);`);
		const notesBefore = await objectsOfNotesSchema(instance.harness);
		await succeeded(uninstall(instance, "delete"));

		await startAgain(instance);

		expect(await schemaOfGallery(instance.harness)).toEqual(NO_SCHEMA);
		expect(await pluginsWithDataDeletion(instance.harness.sql)).toEqual([]);
		expect(await objectsOfNotesSchema(instance.harness)).toEqual(notesBefore);
	});
});

describe("uninstalling a plugin and keeping its data", () => {
	test("leaves its schema and all its rows, also after the next start", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);
		const before = await rowsOf(instance.harness, GALLERY);

		const uninstalled = await succeeded(uninstall(instance, "keep"));
		await startAgain(instance);

		expect(uninstalled).toMatchObject({ plugin: GALLERY, data: "kept" });
		expect(await installedPluginIds(instance.harness)).toEqual([]);
		expect(await schemaOfGallery(instance.harness)).toEqual(MIGRATED_SCHEMA);
		expect(await rowsOf(instance.harness, GALLERY)).toEqual(before);
	});

	test("lets a new installation of the same ID find the data again", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);
		const before = await rowsOf(instance.harness, GALLERY);
		await succeeded(uninstall(instance, "keep"));
		await startAgain(instance);

		await succeeded(installGallery(instance));

		expect(await installedPluginIds(instance.harness)).toEqual([GALLERY]);
		expect(
			await instance.harness.sql`SELECT id FROM plugin_acme__gallery.pictures`,
		).toEqual([{ id: "sunset" }]);
		expect(await rowsOf(instance.harness, GALLERY)).toEqual(before);
	});

	test("withdraws a deletion chosen by an earlier uninstallation of the same ID", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);
		await succeeded(uninstall(instance, "delete"));
		await succeeded(installGallery(instance));

		await succeeded(uninstall(instance, "keep"));
		await startAgain(instance);

		expect((await rowsOf(instance.harness, GALLERY)).objects).toBe(2);
	});
});

describe("the preview of an uninstallation", () => {
	test("names the number of links of other plugins to objects of the plugin, which deleting its data removes", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		const preview = await succeeded(
			call(instance.harness, ADMIN, "core.previewPluginUninstallation", {
				plugin: GALLERY,
			}),
		);

		expect(preview).toEqual({
			plugin: GALLERY,
			version: "1.0.0",
			digest: instance.digest,
			foreignLinks: 2,
			requiredBy: [],
		});
	});

	test("names the active plugins that require it", async () => {
		const instance = await startInstance();
		await installRequiringPlugin(instance, { isMarkedActive: true });

		const preview = await succeeded(
			call(instance.harness, ADMIN, "core.previewPluginUninstallation", {
				plugin: GALLERY,
			}),
		);

		expect(preview).toMatchObject({ requiredBy: [BOARD] });
	});

	test("fails with plugin_not_installed for a plugin that is not installed", async () => {
		const instance = await startInstance();

		const result = await call(
			instance.harness,
			ADMIN,
			"core.previewPluginUninstallation",
			{ plugin: NOTES },
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.plugin_not_installed" },
		});
	});

	test("is denied to an actor who is not an instance admin", async () => {
		const instance = await startInstance();

		const result = await call(
			instance.harness,
			ALICE,
			"core.previewPluginUninstallation",
			{ plugin: GALLERY },
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
	});
});

async function installRequiringPlugin(
	{ harness }: Instance,
	{ isMarkedActive }: { readonly isMarkedActive: boolean },
): Promise<void> {
	const bytes = artifactOf(BOARD, { [GALLERY]: "^1.0.0" });
	await harness.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES ('acme', 'board', '1.0.0', ${sha256Of(bytes)}, 'built_in', ${isMarkedActive}, ${bytes}, ${INSTALLED_AT})`;
}

describe("the plugins requiring a plugin", () => {
	test.each(["keep", "delete"] as const)(
		"reject uninstalling it with %s while one of them is marked active, naming them",
		async (data) => {
			const instance = await startInstance();
			await installRequiringPlugin(instance, { isMarkedActive: true });

			const result = await uninstall(instance, data);

			expect(result).toMatchObject({
				ok: false,
				failure: {
					kind: "conflict",
					code: "core.plugin_required",
					detail: expect.stringContaining(`"${BOARD}"`),
				},
			});
			expect(await installedPluginIds(instance.harness)).toEqual([
				BOARD,
				GALLERY,
			]);
		},
	);

	test("do not hold it back while none of them is marked active", async () => {
		const instance = await startInstance();
		await installRequiringPlugin(instance, { isMarkedActive: false });

		await succeeded(uninstall(instance, "keep"));

		expect(await installedPluginIds(instance.harness)).toEqual([BOARD]);
	});
});

describe("an uninstallation", () => {
	test.each([
		["keep", "kept"],
		["delete", "deleted"],
	] as const)(
		"with %s records an audit entry naming plugin, version, digest, source and the data %s",
		async (data, pluginData) => {
			const instance = await startInstance();

			await succeeded(uninstall(instance, data));

			expect(
				await succeeded(
					call(instance.harness, ADMIN, "core.listInstanceAuditEntries", {
						limit: 1,
						cursor: null,
					}),
				),
			).toMatchObject({
				entries: [
					{
						operation: "core.uninstallPlugin",
						actor: ADMIN,
						result: "succeeded",
						plugin: {
							plugin: GALLERY,
							version: "1.0.0",
							digest: instance.digest,
						},
						source: {
							publisher: "acme",
							url: instance.source.urlOf(SOURCE_FILE).href,
						},
						pluginData,
					},
				],
			});
		},
	);

	test("of a built-in plugin answers with null source and omits source in the audit entry", async () => {
		const instance = await startInstanceWithBuiltInReference();

		const output = await succeeded(
			call(instance.harness, ADMIN, "core.uninstallPlugin", {
				plugin: WORKBENCH_REFERENCE,
				data: "keep",
			}),
		);

		expect(output).toMatchObject({
			plugin: WORKBENCH_REFERENCE,
			version: "1.0.0",
			digest: instance.referenceDigest,
			source: null,
			data: "kept",
		});
		const { entries } = z
			.object({ entries: z.array(z.looseObject({ operation: z.string() })) })
			.parse(
				await succeeded(
					call(instance.harness, ADMIN, "core.listInstanceAuditEntries", {
						limit: 1,
						cursor: null,
					}),
				),
			);
		expect(entries[0]).toMatchObject({
			operation: "core.uninstallPlugin",
			actor: ADMIN,
			result: "succeeded",
			plugin: {
				plugin: WORKBENCH_REFERENCE,
				version: "1.0.0",
				digest: instance.referenceDigest,
			},
			pluginData: "kept",
		});
		expect(entries[0]).not.toHaveProperty("source");
	});

	test("of a plugin whose source was removed answers with null source and omits source in the audit entry", async () => {
		const instance = await startInstance();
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

		const output = await succeeded(uninstall(instance, "keep"));

		expect(output).toMatchObject({
			plugin: GALLERY,
			version: "1.0.0",
			digest: instance.digest,
			source: null,
			data: "kept",
		});
		const { entries } = z
			.object({ entries: z.array(z.looseObject({ operation: z.string() })) })
			.parse(
				await succeeded(
					call(instance.harness, ADMIN, "core.listInstanceAuditEntries", {
						limit: 1,
						cursor: null,
					}),
				),
			);
		expect(entries[0]).toMatchObject({
			operation: "core.uninstallPlugin",
			actor: ADMIN,
			result: "succeeded",
			plugin: {
				plugin: GALLERY,
				version: "1.0.0",
				digest: instance.digest,
			},
			pluginData: "kept",
		});
		expect(entries[0]).not.toHaveProperty("source");
	});

	test("is denied to an actor who is not an instance admin, leaving the plugin and its data", async () => {
		const instance = await startInstance();
		await storeDataOfGalleryAndNotes(instance);

		const result = await uninstall(instance, "delete", ALICE);
		await startAgain(instance);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(await installedPluginIds(instance.harness)).toEqual([GALLERY]);
		expect((await rowsOf(instance.harness, GALLERY)).objects).toBe(2);
		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.listInstanceAuditEntries", {
					limit: 1,
					cursor: null,
				}),
			),
		).toMatchObject({
			entries: [
				{
					operation: "core.uninstallPlugin",
					actor: ALICE,
					result: "denied",
				},
			],
		});
	});

	test("fails with plugin_not_installed for a plugin that is not installed", async () => {
		const instance = await startInstance();

		const result = await call(instance.harness, ADMIN, "core.uninstallPlugin", {
			plugin: NOTES,
			data: "keep",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.plugin_not_installed" },
		});
	});

	test("of a loaded plugin is reported as a pending restart", async () => {
		const instance = await startInstance();
		await succeeded(uninstall(instance, "keep"));

		const status = await succeeded(
			call(instance.harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(status).toEqual({
			isRestartPending: true,
			pendingPlugins: [{ plugin: GALLERY, isMarkedActive: false }],
		});
	});

	test("with its data of a plugin that is not loaded is reported as a pending restart", async () => {
		const instance = await startInstance();
		await installRequiringPlugin(instance, { isMarkedActive: false });
		await succeeded(
			call(instance.harness, ADMIN, "core.uninstallPlugin", {
				plugin: BOARD,
				data: "delete",
			}),
		);

		const listed = await succeeded(
			call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(listed).toMatchObject({ isRestartPending: true });
	});
});
