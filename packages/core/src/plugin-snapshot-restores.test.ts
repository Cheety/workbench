import { afterEach, describe, expect, test } from "bun:test";
import type { ArtifactDescription } from "./artifact-format.ts";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { restorePluginSnapshots } from "./plugin-snapshot-restores.ts";
import { takePluginSnapshots } from "./plugin-snapshots.ts";
import { type Migration, migrateSchemas } from "./schema-migrations.ts";
import { schemaName } from "./schema-name.ts";
import {
	type OperationHarness,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { tarball } from "./testing/tarballs.ts";

const GALLERY = "acme/gallery";

const NOTES = "acme/notes";

const GALLERY_SCHEMA = "plugin_acme__gallery";

const INSTALLED_AT = new Date("2026-12-01T08:00:00.000Z");

const TAKEN_AT = new Date("2026-12-02T04:00:00.000Z");

const RESTORED_AT = new Date("2026-12-03T04:00:00.000Z");

const KEPT_USER = "00000000-0000-4000-8000-0000000000a1";

const DELETED_USER = "00000000-0000-4000-8000-0000000000a2";

const CREATE_PICTURES: Migration = {
	name: "0001_create_pictures.sql",
	sql: `
		CREATE TABLE pictures (
			id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
			title text NOT NULL,
			title_length integer GENERATED ALWAYS AS (length(title)) STORED
		);
		CREATE TABLE albums (
			id serial PRIMARY KEY,
			cover integer NOT NULL REFERENCES pictures (id)
		);
		INSERT INTO pictures (title) VALUES ('Placeholder');`,
};

const ADD_CAPTIONS: Migration = {
	name: "0002_add_captions.sql",
	sql: "ALTER TABLE pictures ADD COLUMN caption text;",
};

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function galleryArtifact(
	version: string,
	migrations: readonly Migration[],
): Uint8Array {
	const description: ArtifactDescription = {
		format: 1,
		plugin: GALLERY,
		version,
		essential: false,
		server: "server/plugin.js",
		migrations: migrations.map(({ name }) => `migrations/${name}`),
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${GALLERY}" } };\n`,
		},
		...migrations.map(({ name, sql }) => ({
			path: `migrations/${name}`,
			content: sql,
		})),
	]);
}

const GALLERY_1 = galleryArtifact("1.0.0", [CREATE_PICTURES]);

const GALLERY_2 = galleryArtifact("2.0.0", [CREATE_PICTURES, ADD_CAPTIONS]);

type Gallery = {
	readonly harness: OperationHarness;
	readonly workspace: string;
};

async function migrate(
	harness: OperationHarness,
	migrations: readonly Migration[],
): Promise<void> {
	const run = await migrateSchemas(
		{
			databaseUrl: new Secret(harness.databaseUrl),
			connectionTimeoutMs: 2_000,
			statementTimeoutMs: 5_000,
			lockRetryDelayMs: () => 0,
			setTimer: setSystemTimer,
			logger: recordingLogger().logger,
		},
		[{ schema: schemaName(GALLERY_SCHEMA), migrations }],
		new AbortController().signal,
	);
	expect(run).toMatchObject({ stopped: false, outcomes: [{ migrated: true }] });
}

async function startWithGalleryInVersion1(): Promise<Gallery> {
	const harness = await startOperationHarness({ plugins: [] });
	stops.push(harness.stop);
	const workspace = await harness.createWorkspace("Trips", []);
	await harness.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES ('acme', 'gallery', '1.0.0', ${sha256Of(GALLERY_1)}, 'added', true, ${GALLERY_1}, ${INSTALLED_AT})`;
	await migrate(harness, [CREATE_PICTURES]);
	await harness.sql.unsafe(`
		INSERT INTO plugin_acme__gallery.pictures (title) VALUES ('Sunset'), ('Dawn');
		INSERT INTO plugin_acme__gallery.albums (cover) VALUES (2);
		CREATE SCHEMA plugin_acme__notes;
		CREATE TABLE plugin_acme__notes.notes (title text NOT NULL);
		INSERT INTO plugin_acme__notes.notes (title) VALUES ('Trip');
	`);
	await harness.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			(${GALLERY}, 'picture', 'sunset', ${workspace}, 'Sunset'),
			(${GALLERY}, 'picture', 'dawn', ${workspace}, 'Dawn'),
			(${NOTES}, 'note', 'trip', ${workspace}, 'Trip')`;
	await harness.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id) VALUES
			(${workspace}, ${GALLERY}, 'picture', 'sunset', 'acme/gallery.similar-to', ${GALLERY}, 'picture', 'dawn'),
			(${workspace}, ${NOTES}, 'note', 'trip', 'acme/notes.illustrated-by', ${GALLERY}, 'picture', 'sunset')`;
	await harness.sql`
		INSERT INTO core.instance_setting_values (setting, value, set_at) VALUES
			('acme/gallery.columns', '3'::jsonb, ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at) VALUES
			('00000000-0000-4000-8000-000000000001', 'acme/gallery.compress', '{}'::jsonb, ${workspace}, ${INSTALLED_AT}, ${INSTALLED_AT})`;
	return { harness, workspace };
}

async function updateToVersion2({ harness }: Gallery): Promise<void> {
	await harness.sql`
		UPDATE core.plugins
		SET version = '2.0.0', digest = ${sha256Of(GALLERY_2)}, artifact = ${GALLERY_2},
			replaced_version = version, replaced_digest = digest, replaced_artifact = artifact
		WHERE publisher = 'acme' AND name = 'gallery'`;
	const { logger } = recordingLogger(() => TAKEN_AT);
	await takePluginSnapshots(harness.sql, { now: () => TAKEN_AT, logger });
	await migrate(harness, [CREATE_PICTURES, ADD_CAPTIONS]);
}

async function changeDataInVersion2({
	harness,
	workspace,
}: Gallery): Promise<void> {
	await harness.sql.unsafe(`
		INSERT INTO plugin_acme__gallery.pictures (title, caption) VALUES ('Noon', 'bright');
		UPDATE plugin_acme__gallery.pictures SET title = 'Sunrise' WHERE title = 'Sunset';
		DELETE FROM plugin_acme__gallery.albums;
		DELETE FROM plugin_acme__gallery.pictures WHERE title = 'Dawn';
		INSERT INTO plugin_acme__notes.notes (title) VALUES ('Hike');
	`);
	await harness.sql`
		DELETE FROM core.objects WHERE plugin = ${GALLERY} AND id = 'dawn'`;
	await harness.sql`
		UPDATE core.objects SET title = 'Sunrise' WHERE plugin = ${GALLERY} AND id = 'sunset'`;
	await harness.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			(${GALLERY}, 'picture', 'noon', ${workspace}, 'Noon'),
			(${NOTES}, 'note', 'hike', ${workspace}, 'Hike')`;
	await harness.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id) VALUES
			(${workspace}, ${GALLERY}, 'picture', 'noon', 'acme/gallery.similar-to', ${GALLERY}, 'picture', 'sunset'),
			(${workspace}, ${NOTES}, 'note', 'hike', 'acme/notes.illustrated-by', ${GALLERY}, 'picture', 'sunset'),
			(${workspace}, ${NOTES}, 'note', 'hike', 'acme/notes.illustrated-by', ${GALLERY}, 'picture', 'noon')`;
	await harness.sql`
		UPDATE core.instance_setting_values SET value = '5'::jsonb WHERE setting = 'acme/gallery.columns'`;
	await harness.sql`
		INSERT INTO core.instance_setting_values (setting, value, set_at) VALUES
			('acme/notes.font', '"serif"'::jsonb, ${RESTORED_AT})`;
	await harness.sql`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at) VALUES
			('00000000-0000-4000-8000-000000000002', 'acme/gallery.caption', '{}'::jsonb, ${workspace}, ${RESTORED_AT}, ${RESTORED_AT}),
			('00000000-0000-4000-8000-000000000003', 'acme/notes.index', '{}'::jsonb, ${workspace}, ${RESTORED_AT}, ${RESTORED_AT})`;
}

async function downgradeToVersion1({ harness }: Gallery): Promise<void> {
	await harness.sql`
		UPDATE core.plugins
		SET version = '1.0.0', digest = ${sha256Of(GALLERY_1)}, artifact = ${GALLERY_1},
			snapshot_to_restore = (
				SELECT id FROM core.plugin_snapshots WHERE plugin = ${GALLERY} AND version = '1.0.0')
		WHERE publisher = 'acme' AND name = 'gallery'`;
}

async function startDowngradedGallery(): Promise<Gallery> {
	const gallery = await startWithGalleryInVersion1();
	await updateToVersion2(gallery);
	await changeDataInVersion2(gallery);
	await downgradeToVersion1(gallery);
	return gallery;
}

async function restore({ harness }: Gallery) {
	const { logger, entries } = recordingLogger(() => RESTORED_AT);
	await restorePluginSnapshots(harness.sql, logger);
	return entries;
}

async function rows(
	{ harness }: Gallery,
	query: string,
): Promise<readonly unknown[]> {
	return [...(await harness.sql.unsafe(query))];
}

describe("restoring the Snapshot of a downgraded plugin", () => {
	test("puts the schema of the plugin back to the state of the Snapshot", async () => {
		const gallery = await startDowngradedGallery();

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT * FROM plugin_acme__gallery.pictures ORDER BY id",
			),
		).toEqual([
			{ id: 1, title: "Placeholder", title_length: 11 },
			{ id: 2, title: "Sunset", title_length: 6 },
			{ id: 3, title: "Dawn", title_length: 4 },
		]);
		expect(
			await rows(gallery, "SELECT * FROM plugin_acme__gallery.albums"),
		).toEqual([{ id: 1, cover: 2 }]);
		expect(
			await rows(
				gallery,
				"INSERT INTO plugin_acme__gallery.pictures (title) VALUES ('Dusk') RETURNING id",
			),
		).toEqual([{ id: 4 }]);
	});

	test("puts the rows of the plugin in the core tables back to the state of the Snapshot", async () => {
		const gallery = await startDowngradedGallery();

		await restore(gallery);

		expect(
			await rows(
				gallery,
				`SELECT migration FROM core.migrations WHERE schema_name = '${GALLERY_SCHEMA}'`,
			),
		).toEqual([{ migration: "0001_create_pictures.sql" }]);
		expect(
			await rows(
				gallery,
				`SELECT id, title FROM core.objects WHERE plugin = '${GALLERY}' ORDER BY id`,
			),
		).toEqual([
			{ id: "dawn", title: "Dawn" },
			{ id: "sunset", title: "Sunset" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT from_id, to_id FROM core.links WHERE link_type = 'acme/gallery.similar-to'",
			),
		).toEqual([{ from_id: "sunset", to_id: "dawn" }]);
		expect(
			await rows(
				gallery,
				"SELECT setting, value FROM core.instance_setting_values WHERE setting LIKE 'acme/gallery.%'",
			),
		).toEqual([{ setting: "acme/gallery.columns", value: 3 }]);
		expect(
			await rows(
				gallery,
				"SELECT name FROM core.jobs WHERE name LIKE 'acme/gallery.%'",
			),
		).toEqual([{ name: "acme/gallery.compress" }]);
	});

	test("keeps the data other plugins created after the update", async () => {
		const gallery = await startDowngradedGallery();

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT title FROM plugin_acme__notes.notes ORDER BY title",
			),
		).toEqual([{ title: "Hike" }, { title: "Trip" }]);
		expect(
			await rows(
				gallery,
				`SELECT id FROM core.objects WHERE plugin = '${NOTES}' ORDER BY id`,
			),
		).toEqual([{ id: "hike" }, { id: "trip" }]);
		expect(
			await rows(
				gallery,
				"SELECT from_id, to_id FROM core.links WHERE link_type = 'acme/notes.illustrated-by' ORDER BY from_id",
			),
		).toEqual([
			{ from_id: "hike", to_id: "sunset" },
			{ from_id: "trip", to_id: "sunset" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT setting FROM core.instance_setting_values WHERE setting LIKE 'acme/notes.%'",
			),
		).toEqual([{ setting: "acme/notes.font" }]);
		expect(
			await rows(
				gallery,
				"SELECT name FROM core.jobs WHERE name LIKE 'acme/notes.%'",
			),
		).toEqual([{ name: "acme/notes.index" }]);
	});

	test("keeps the document of an object the Snapshot has", async () => {
		const gallery = await startWithGalleryInVersion1();
		await updateToVersion2(gallery);
		await gallery.harness.sql`
			INSERT INTO core.collab_documents (plugin, type, id, workspace_id, read_right, edit_right, bound_at)
			VALUES (${GALLERY}, 'picture', 'sunset', ${gallery.workspace}, 'acme/gallery.read', 'acme/gallery.edit', ${RESTORED_AT})`;
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(gallery, "SELECT plugin, id FROM core.collab_documents"),
		).toEqual([{ plugin: GALLERY, id: "sunset" }]);
	});

	test("brings back no setting value of a user deleted after the Snapshot", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		await harness.createUser({ id: KEPT_USER, name: "Kept" });
		await harness.createUser({ id: DELETED_USER, name: "Deleted" });
		await harness.sql`
			INSERT INTO core.user_setting_values (actor_kind, actor_id, setting, value, set_at) VALUES
				('user', ${KEPT_USER}, 'acme/gallery.columns', '2'::jsonb, ${INSTALLED_AT}),
				('user', ${DELETED_USER}, 'acme/gallery.columns', '4'::jsonb, ${INSTALLED_AT})`;
		await updateToVersion2(gallery);
		await harness.sql`
			DELETE FROM core.user_setting_values
			WHERE actor_kind = 'user' AND actor_id = ${DELETED_USER}`;
		await harness.sql`DELETE FROM core.users WHERE id = ${DELETED_USER}`;
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT actor_id, value FROM core.user_setting_values WHERE setting = 'acme/gallery.columns' ORDER BY actor_id",
			),
		).toEqual([{ actor_id: KEPT_USER, value: 2 }]);
	});

	test("logs the restored Snapshot and restores it only once", async () => {
		const gallery = await startDowngradedGallery();

		const first = await restore(gallery);
		await gallery.harness.sql.unsafe(
			"INSERT INTO plugin_acme__gallery.pictures (title) VALUES ('Dusk')",
		);
		const second = await restore(gallery);

		expect(
			first.filter(({ message }) => message === "plugin snapshot restored"),
		).toEqual([
			{
				level: "info",
				message: "plugin snapshot restored",
				time: RESTORED_AT.toISOString(),
				plugin: GALLERY,
				version: "1.0.0",
				takenAt: TAKEN_AT.toISOString(),
			},
		]);
		expect(second).toEqual([]);
		expect(
			await rows(
				gallery,
				"SELECT title FROM plugin_acme__gallery.pictures WHERE title = 'Dusk'",
			),
		).toEqual([{ title: "Dusk" }]);
	});

	test("fails and changes nothing while an object outside the schema of the plugin depends on it", async () => {
		const gallery = await startDowngradedGallery();
		await gallery.harness.sql.unsafe(`
			CREATE TABLE plugin_acme__notes.illustrations (
				picture integer REFERENCES plugin_acme__gallery.pictures (id)
			);
		`);

		const restoring = restore(gallery);

		await expect(restoring).rejects.toThrow(
			/plugin_acme__notes\.illustrations/,
		);
		expect(
			await rows(
				gallery,
				`SELECT migration FROM core.migrations WHERE schema_name = '${GALLERY_SCHEMA}' ORDER BY migration`,
			),
		).toEqual([
			{ migration: "0001_create_pictures.sql" },
			{ migration: "0002_add_captions.sql" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT title FROM plugin_acme__gallery.pictures ORDER BY id",
			),
		).toEqual([
			{ title: "Placeholder" },
			{ title: "Sunrise" },
			{ title: "Noon" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT snapshot_to_restore IS NOT NULL AS is_queued FROM core.plugins",
			),
		).toEqual([{ is_queued: true }]);
	});

	test("fails and changes nothing when the schema it rebuilt lacks a table the Snapshot holds", async () => {
		const gallery = await startWithGalleryInVersion1();
		await gallery.harness.sql.unsafe(`
			CREATE TABLE plugin_acme__gallery.extra (label text NOT NULL);
			INSERT INTO plugin_acme__gallery.extra (label) VALUES ('kept');
		`);
		await updateToVersion2(gallery);
		await changeDataInVersion2(gallery);
		await downgradeToVersion1(gallery);

		const restoring = restore(gallery);

		await expect(restoring).rejects.toThrow(/plugin_acme__gallery\.extra/);
		expect(
			await rows(
				gallery,
				`SELECT migration FROM core.migrations WHERE schema_name = '${GALLERY_SCHEMA}' ORDER BY migration`,
			),
		).toEqual([
			{ migration: "0001_create_pictures.sql" },
			{ migration: "0002_add_captions.sql" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT title, caption FROM plugin_acme__gallery.pictures ORDER BY id",
			),
		).toEqual([
			{ title: "Placeholder", caption: null },
			{ title: "Sunrise", caption: null },
			{ title: "Noon", caption: "bright" },
		]);
		expect(
			await rows(gallery, "SELECT label FROM plugin_acme__gallery.extra"),
		).toEqual([{ label: "kept" }]);
		expect(
			await rows(
				gallery,
				`SELECT id FROM core.objects WHERE plugin = '${GALLERY}' ORDER BY id`,
			),
		).toEqual([{ id: "noon" }, { id: "sunset" }]);
		await expect(restore(gallery)).rejects.toThrow(
			/plugin_acme__gallery\.extra/,
		);
	});
});
