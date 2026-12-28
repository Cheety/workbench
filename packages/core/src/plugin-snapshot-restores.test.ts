import { afterEach, describe, expect, test } from "bun:test";
import { actorId, workspaceId } from "@workbench/sdk";
import { SQL } from "bun";
import * as Y from "yjs";
import { z } from "zod";
import { ScopeList } from "./api-tokens.ts";
import type { ArtifactDescription } from "./artifact-format.ts";
import { createCollabStore } from "./collab-documents.ts";
import { CollabDocumentSync, isDocumentFrame } from "./collab-sync.ts";
import { Secret } from "./config.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { registerEvents } from "./event-registry.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { grantMembership } from "./memberships.ts";
import { type Migration, readMigrations } from "./migration-files.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { restorePluginSnapshots } from "./plugin-snapshot-restores.ts";
import {
	rememberStartedArtifacts,
	takePluginSnapshots,
} from "./plugin-snapshots.ts";
import {
	bytesOfBase64,
	type ClientFrame,
	type ServerFrame,
} from "./realtime-frames.ts";
import { createRealtimeHub, type RealtimeConnection } from "./realtime-hub.ts";
import { roleName } from "./role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
	migrateSchemas,
} from "./schema-migrations.ts";
import { CORE_SCHEMA, schemaName } from "./schema-name.ts";
import {
	type OperationHarness,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { tarball } from "./testing/tarballs.ts";
import { createWorkspace } from "./workspaces.ts";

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

const NOT_STOPPED = new AbortController().signal;

function migrationRunnerFor(databaseUrl: string): MigrationRunner {
	return {
		databaseUrl: new Secret(databaseUrl),
		connectionTimeoutMs: 2_000,
		statementTimeoutMs: 5_000,
		logger: recordingLogger().logger,
	};
}

async function migrate(
	databaseUrl: string,
	migrations: readonly Migration[],
): Promise<void> {
	const run = await migrateSchemas(
		migrationRunnerFor(databaseUrl),
		[{ schema: schemaName(GALLERY_SCHEMA), migrations }],
		NOT_STOPPED,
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
	await migrate(harness.databaseUrl, [CREATE_PICTURES]);
	await rememberStartedArtifacts(harness.sql, [
		{ plugin: GALLERY, version: "1.0.0", digest: sha256Of(GALLERY_1) },
	]);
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
	await migrate(harness.databaseUrl, [CREATE_PICTURES, ADD_CAPTIONS]);
	await rememberStartedArtifacts(harness.sql, [
		{ plugin: GALLERY, version: "2.0.0", digest: sha256Of(GALLERY_2) },
	]);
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

async function bindDocument(
	{ harness, workspace }: Gallery,
	object: string,
	updates: readonly Uint8Array[],
	plugin = GALLERY,
): Promise<void> {
	const type = plugin === GALLERY ? "picture" : "note";
	const [bound] = z.tuple([z.object({ document_id: z.string() })]).parse([
		...(await harness.sql`
			INSERT INTO core.collab_documents (plugin, type, id, workspace_id, stored_bytes, stored_updates,
				read_right, edit_right, bound_at)
			VALUES (${plugin}, ${type}, ${object}, ${workspace},
				${updates.reduce((bytes, update) => bytes + update.byteLength, 0)}, ${updates.length},
				${`${plugin}.read`}, ${`${plugin}.edit`}, ${INSTALLED_AT})
			RETURNING document_id::text`),
	]);
	for (const update of updates)
		await harness.sql`
			INSERT INTO core.collab_updates (document_id, content, stored_at)
			VALUES (${bound.document_id}::bigint, ${update}, ${INSTALLED_AT})`;
}

async function chooseShortcuts(
	{ harness }: Gallery,
	chosen: readonly (readonly [
		user: string,
		command: string,
		shortcut: string,
	])[],
): Promise<void> {
	for (const [user, command, shortcut] of chosen)
		await harness.sql`
			INSERT INTO core.shortcuts (actor_kind, actor_id, command, shortcut, set_at)
			VALUES ('user', ${user}, ${command}, ${shortcut}, ${INSTALLED_AT})`;
}

async function approveOverrides(
	{ harness }: Gallery,
	approved: readonly (readonly [
		plugin: string,
		kind: "view" | "command",
		target: string,
	])[],
): Promise<void> {
	for (const [plugin, kind, target] of approved)
		await harness.sql`
			INSERT INTO core.override_approvals (kind, target, plugin, approved_at)
			VALUES (${kind}, ${target}, ${plugin}, ${INSTALLED_AT})`;
}

const EVENT_IDS = {
	"acme/notes.noteWritten": "00000000-0000-4000-8000-0000000000e1",
	"acme/notes.noteRenamed": "00000000-0000-4000-8000-0000000000e2",
	"acme/notes.noteArchived": "00000000-0000-4000-8000-0000000000e3",
	"acme/notes.noteDeleted": "00000000-0000-4000-8000-0000000000e4",
} as const;

type EventName = keyof typeof EVENT_IDS;

async function publishEvents(
	{ harness, workspace }: Gallery,
	names: readonly EventName[],
): Promise<void> {
	for (const name of names)
		await harness.sql`
			INSERT INTO core.events (id, name, version, occurred_at, workspace_id, payload)
			VALUES (${EVENT_IDS[name]}, ${name}, 1, ${INSTALLED_AT}, ${workspace}, '{}'::jsonb)`;
}

async function queueDeliveries(
	{ harness }: Gallery,
	deliveries: readonly (readonly [subscriber: string, event: EventName])[],
): Promise<void> {
	for (const [subscriber, event] of deliveries)
		await harness.sql`
			INSERT INTO core.event_deliveries (event_id, event_sequence, subscriber, next_attempt_at)
			SELECT id, sequence, ${subscriber}, ${INSTALLED_AT} FROM core.events
			WHERE id = ${EVENT_IDS[event]}`;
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

	test("removes a document bound after the Snapshot to an object the Snapshot has", async () => {
		const gallery = await startWithGalleryInVersion1();
		await updateToVersion2(gallery);
		await bindDocument(gallery, "sunset", [Uint8Array.of(1)]);
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(await rows(gallery, "SELECT id FROM core.collab_documents")).toEqual(
			[],
		);
	});

	test("puts the document of an object back to its content in the Snapshot", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness, workspace } = gallery;
		await bindDocument(gallery, "sunset", [Uint8Array.of(1, 2)]);
		await updateToVersion2(gallery);
		await harness.sql`
			INSERT INTO core.collab_updates (document_id, content, stored_at)
			SELECT document_id, ${Uint8Array.of(3)}, ${RESTORED_AT} FROM core.collab_documents`;
		await harness.sql`
			UPDATE core.collab_documents SET stored_bytes = 3, stored_updates = 2`;
		await harness.sql`
			INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
				(${NOTES}, 'note', 'hike', ${workspace}, 'Hike')`;
		await bindDocument(gallery, "hike", [Uint8Array.of(9)], NOTES);
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				`SELECT document.plugin, document.id, document.stored_bytes, document.stored_updates,
					array_agg(encode(updated.content, 'hex') ORDER BY updated.sequence) AS contents
				FROM core.collab_documents document
				JOIN core.collab_updates updated USING (document_id)
				GROUP BY document.document_id ORDER BY document.plugin`,
			),
		).toEqual([
			{
				plugin: GALLERY,
				id: "sunset",
				stored_bytes: 2,
				stored_updates: 1,
				contents: ["0102"],
			},
			{
				plugin: NOTES,
				id: "hike",
				stored_bytes: 1,
				stored_updates: 1,
				contents: ["09"],
			},
		]);
	});

	test("puts the shortcuts of the commands of the plugin back to the Snapshot and brings back none of a deleted user", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		await harness.createUser({ id: KEPT_USER, name: "Kept" });
		await harness.createUser({ id: DELETED_USER, name: "Deleted" });
		await chooseShortcuts(gallery, [
			[KEPT_USER, "acme/gallery.openPicture", "Mod+O"],
			[DELETED_USER, "acme/gallery.openPicture", "Mod+O"],
		]);
		await updateToVersion2(gallery);
		await harness.sql`
			UPDATE core.shortcuts SET shortcut = 'Mod+K' WHERE command = 'acme/gallery.openPicture'`;
		await chooseShortcuts(gallery, [
			[KEPT_USER, "acme/gallery.zoom", "Mod+Z"],
			[KEPT_USER, "acme/notes.find", "Mod+F"],
		]);
		await harness.sql`
			DELETE FROM core.shortcuts WHERE actor_kind = 'user' AND actor_id = ${DELETED_USER}`;
		await harness.sql`DELETE FROM core.users WHERE id = ${DELETED_USER}`;
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT actor_id, command, shortcut FROM core.shortcuts ORDER BY actor_id, command",
			),
		).toEqual([
			{
				actor_id: KEPT_USER,
				command: "acme/gallery.openPicture",
				shortcut: "Mod+O",
			},
			{ actor_id: KEPT_USER, command: "acme/notes.find", shortcut: "Mod+F" },
		]);
	});

	test("leaves out a shortcut of the Snapshot that a command of another plugin took since", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		await harness.createUser({ id: KEPT_USER, name: "Kept" });
		await chooseShortcuts(gallery, [
			[KEPT_USER, "acme/gallery.openPicture", "Mod+O"],
			[KEPT_USER, "acme/gallery.share", "Mod+S"],
		]);
		await updateToVersion2(gallery);
		await harness.sql`DELETE FROM core.shortcuts WHERE command = 'acme/gallery.share'`;
		await chooseShortcuts(gallery, [[KEPT_USER, "acme/notes.save", "Mod+S"]]);
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT command, shortcut FROM core.shortcuts ORDER BY command",
			),
		).toEqual([
			{ command: "acme/gallery.openPicture", shortcut: "Mod+O" },
			{ command: "acme/notes.save", shortcut: "Mod+S" },
		]);
	});

	test("withdraws the override approvals the plugin got after the Snapshot and keeps those revoked since revoked", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		await approveOverrides(gallery, [
			[GALLERY, "view", "acme/notes.noteView"],
			[GALLERY, "command", "acme/notes.createNote"],
		]);
		await updateToVersion2(gallery);
		await harness.sql`
			DELETE FROM core.override_approvals WHERE kind = 'command' AND target = 'acme/notes.createNote'`;
		await approveOverrides(gallery, [
			[GALLERY, "view", "acme/notes.boardView"],
			[NOTES, "view", "acme/gallery.pictureView"],
		]);
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT plugin, kind, target FROM core.override_approvals ORDER BY plugin, target",
			),
		).toEqual([
			{ plugin: GALLERY, kind: "view", target: "acme/notes.noteView" },
			{ plugin: NOTES, kind: "view", target: "acme/gallery.pictureView" },
		]);
	});

	test("reopens the deliveries to the handlers of the plugin it settled since without delivering an event twice", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		await publishEvents(gallery, [
			"acme/notes.noteWritten",
			"acme/notes.noteRenamed",
			"acme/notes.noteArchived",
		]);
		await queueDeliveries(gallery, [
			[GALLERY, "acme/notes.noteWritten"],
			[GALLERY, "acme/notes.noteRenamed"],
			[GALLERY, "acme/notes.noteArchived"],
			[NOTES, "acme/notes.noteArchived"],
		]);
		await harness.sql`
			UPDATE core.event_deliveries SET attempts = 1, delivered_at = ${INSTALLED_AT}
			WHERE event_id = ${EVENT_IDS["acme/notes.noteWritten"]}`;
		await harness.sql`
			UPDATE core.event_deliveries SET attempts = 2
			WHERE event_id = ${EVENT_IDS["acme/notes.noteArchived"]} AND subscriber = ${GALLERY}`;
		await updateToVersion2(gallery);
		await harness.sql`
			UPDATE core.event_deliveries SET attempts = attempts + 1, delivered_at = ${RESTORED_AT}
			WHERE event_id = ${EVENT_IDS["acme/notes.noteRenamed"]}`;
		await harness.sql`
			UPDATE core.event_deliveries
			SET attempts = 5, dead_lettered_at = ${RESTORED_AT}, failure_reason = 'handler failed'
			WHERE event_id = ${EVENT_IDS["acme/notes.noteArchived"]}`;
		await publishEvents(gallery, ["acme/notes.noteDeleted"]);
		await queueDeliveries(gallery, [[GALLERY, "acme/notes.noteDeleted"]]);
		await harness.sql`
			UPDATE core.event_deliveries
			SET attempts = 5, dead_lettered_at = ${RESTORED_AT}, failure_reason = 'handler failed'
			WHERE event_id = ${EVENT_IDS["acme/notes.noteDeleted"]}`;
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				`SELECT event.name, delivery.subscriber, delivery.attempts,
					delivery.delivered_at IS NOT NULL AS is_delivered,
					delivery.dead_lettered_at IS NOT NULL AS is_dead_lettered
				FROM core.event_deliveries delivery
				JOIN core.events event ON event.id = delivery.event_id
				ORDER BY event.sequence, delivery.subscriber`,
			),
		).toEqual([
			{
				name: "acme/notes.noteWritten",
				subscriber: GALLERY,
				attempts: 1,
				is_delivered: true,
				is_dead_lettered: false,
			},
			{
				name: "acme/notes.noteRenamed",
				subscriber: GALLERY,
				attempts: 1,
				is_delivered: true,
				is_dead_lettered: false,
			},
			{
				name: "acme/notes.noteArchived",
				subscriber: GALLERY,
				attempts: 2,
				is_delivered: false,
				is_dead_lettered: false,
			},
			{
				name: "acme/notes.noteArchived",
				subscriber: NOTES,
				attempts: 5,
				is_delivered: false,
				is_dead_lettered: true,
			},
			{
				name: "acme/notes.noteDeleted",
				subscriber: GALLERY,
				attempts: 5,
				is_delivered: false,
				is_dead_lettered: true,
			},
		]);
	});

	test("brings back no document of a workspace deleted after the Snapshot", async () => {
		const gallery = await startWithGalleryInVersion1();
		const { harness } = gallery;
		const purged = await harness.createWorkspace("Purged", []);
		await harness.sql`
			INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
				(${GALLERY}, 'picture', 'harbour', ${purged}, 'Harbour')`;
		await bindDocument({ harness, workspace: purged }, "harbour", [
			Uint8Array.of(7),
		]);
		await updateToVersion2(gallery);
		await harness.sql`DELETE FROM core.collab_documents WHERE workspace_id = ${purged}`;
		await harness.sql`DELETE FROM core.objects WHERE workspace_id = ${purged}`;
		await harness.sql`DELETE FROM core.memberships WHERE workspace_id = ${purged}`;
		await harness.sql`DELETE FROM core.workspaces WHERE id = ${purged}`;
		await downgradeToVersion1(gallery);

		await restore(gallery);

		expect(
			await rows(
				gallery,
				"SELECT id FROM core.collab_documents UNION ALL SELECT document_id::text FROM core.collab_updates",
			),
		).toEqual([]);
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

	test("lets the next Snapshot keep the restored data when the plugin is updated again before the restart", async () => {
		const gallery = await startDowngradedGallery();
		await gallery.harness.sql`
			UPDATE core.plugins
			SET version = '2.0.0', digest = ${sha256Of(GALLERY_2)}, artifact = ${GALLERY_2},
				replaced_version = version, replaced_digest = digest, replaced_artifact = artifact
			WHERE publisher = 'acme' AND name = 'gallery'`;
		await restore(gallery);

		await takePluginSnapshots(gallery.harness.sql, {
			now: () => RESTORED_AT,
			logger: recordingLogger(() => RESTORED_AT).logger,
		});

		expect([
			...(await gallery.harness.sql`
				SELECT version, digest, replaced_by_version, taken_at FROM core.plugin_snapshots
				WHERE plugin = ${GALLERY} ORDER BY id`),
		]).toEqual([
			{
				version: "1.0.0",
				digest: sha256Of(GALLERY_1),
				replaced_by_version: "2.0.0",
				taken_at: TAKEN_AT,
			},
			{
				version: "1.0.0",
				digest: sha256Of(GALLERY_1),
				replaced_by_version: "2.0.0",
				taken_at: RESTORED_AT,
			},
		]);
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

	test("fails naming the column, changes nothing and keeps the Snapshot queued when a core table holding its rows got a NOT NULL column since", async () => {
		const gallery = await startDowngradedGallery();
		await gallery.harness.sql.unsafe(`
			ALTER TABLE core.objects ADD COLUMN archived boolean NOT NULL DEFAULT false
		`);

		const restoring = restore(gallery);

		await expect(restoring).rejects.toThrow(
			'the Snapshot of plugin "acme/gallery" is not restored, because the core columns "core.objects.archived" are NOT NULL, but the Snapshot holds no value for them',
		);
		expect(
			await rows(
				gallery,
				`SELECT id, title FROM core.objects WHERE plugin = '${GALLERY}' ORDER BY id`,
			),
		).toEqual([
			{ id: "noon", title: "Noon" },
			{ id: "sunset", title: "Sunrise" },
		]);
		expect(
			await rows(
				gallery,
				"SELECT snapshot_to_restore IS NOT NULL AS is_queued FROM core.plugins",
			),
		).toEqual([{ is_queued: true }]);
	});

	test("fails naming the plugin and the reason, changes nothing and keeps the Snapshot queued when its artifact is invalid", async () => {
		const gallery = await startDowngradedGallery();
		await gallery.harness.sql`
			UPDATE core.plugin_snapshots SET artifact = '\\x010203'::bytea`;

		const restoring = restore(gallery);

		await expect(restoring).rejects.toThrow(
			'the Snapshot of plugin "acme/gallery" is not restored, because the artifact is invalid: the archive is not gzip-compressed',
		);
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

const FIRST_MIGRATION_WITH_THE_SNAPSHOT_FORMAT =
	"0075_mark_the_format_of_plugin_snapshots.sql";

const TRIPS = workspaceId("00000000-0000-4000-8000-0000000000b1");

async function databaseBeforeSnapshotsHadAFormat(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	stops.push(database.drop);
	const migrations = await readMigrations(CORE_MIGRATIONS_DIRECTORY);
	await migrateSchemas(
		migrationRunnerFor(database.url),
		[
			{
				schema: CORE_SCHEMA,
				migrations: migrations.filter(
					({ name }) => name < FIRST_MIGRATION_WITH_THE_SNAPSHOT_FORMAT,
				),
			},
		],
		NOT_STOPPED,
	);
	return database;
}

async function galleryWithDocumentShortcutApprovalAndDelivery({
	sql,
	url,
}: FreshDatabase): Promise<void> {
	await createWorkspace(sql, {
		id: TRIPS,
		name: "Trips",
		createdAt: INSTALLED_AT,
	});
	await sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${KEPT_USER}, 'kept', NULL, ${INSTALLED_AT})`;
	await sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES ('acme', 'gallery', '2.0.0', ${sha256Of(GALLERY_2)}, 'added', true, ${GALLERY_2}, ${INSTALLED_AT})`;
	await migrate(url, [CREATE_PICTURES]);
	await sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			(${GALLERY}, 'picture', 'sunset', ${TRIPS}, 'Sunset'),
			(${GALLERY}, 'picture', 'dawn', ${TRIPS}, 'Dawn')`;
	await sql`
		WITH bound AS (
			INSERT INTO core.collab_documents (plugin, type, id, workspace_id, stored_bytes, stored_updates,
				read_right, edit_right, bound_at)
			VALUES (${GALLERY}, 'picture', 'sunset', ${TRIPS}, 1, 1,
				'acme/gallery.read', 'acme/gallery.edit', ${INSTALLED_AT})
			RETURNING document_id)
		INSERT INTO core.collab_updates (document_id, content, stored_at)
		SELECT document_id, ${Uint8Array.of(1)}, ${INSTALLED_AT} FROM bound`;
	await sql`
		INSERT INTO core.shortcuts (actor_kind, actor_id, command, shortcut, set_at)
		VALUES ('user', ${KEPT_USER}, 'acme/gallery.openPicture', 'Mod+O', ${INSTALLED_AT})`;
	await sql`
		INSERT INTO core.override_approvals (kind, target, plugin, approved_at)
		VALUES ('view', 'acme/notes.noteView', ${GALLERY}, ${INSTALLED_AT})`;
	await sql`
		INSERT INTO core.events (id, name, version, occurred_at, workspace_id, payload)
		VALUES (${EVENT_IDS["acme/notes.noteWritten"]}, 'acme/notes.noteWritten', 1, ${INSTALLED_AT}, ${TRIPS}, '{}'::jsonb)`;
	await sql`
		INSERT INTO core.event_deliveries (event_id, event_sequence, subscriber, attempts, next_attempt_at)
		SELECT id, sequence, ${GALLERY}, 1, ${INSTALLED_AT} FROM core.events`;
}

async function snapshotAsTakenBeforeItsFormat(sql: SQL): Promise<string> {
	const [snapshot] = z.tuple([z.object({ id: z.string() })]).parse([
		...(await sql`
			INSERT INTO core.plugin_snapshots (plugin, version, digest, artifact, replaced_by_version, taken_at)
			VALUES (${GALLERY}, '1.0.0', ${sha256Of(GALLERY_1)}, ${GALLERY_1}, '2.0.0', ${TAKEN_AT})
			RETURNING id::text`),
	]);
	await sql`
		INSERT INTO core.plugin_snapshot_rows (snapshot_id, relation, content)
		SELECT ${snapshot.id}::bigint, 'core.migrations', to_jsonb(kept)
		FROM core.migrations kept WHERE schema_name = ${GALLERY_SCHEMA}
		UNION ALL
		SELECT ${snapshot.id}::bigint, 'core.objects', to_jsonb(kept)
		FROM core.objects kept WHERE plugin = ${GALLERY}`;
	return snapshot.id;
}

async function changeDocumentShortcutApprovalAndDelivery(
	sql: SQL,
): Promise<void> {
	await sql`
		INSERT INTO core.collab_updates (document_id, content, stored_at)
		SELECT document_id, ${Uint8Array.of(2)}, ${RESTORED_AT} FROM core.collab_documents`;
	await sql`
		INSERT INTO core.collab_documents (plugin, type, id, workspace_id, stored_bytes, stored_updates,
			read_right, edit_right, bound_at)
		VALUES (${GALLERY}, 'picture', 'dawn', ${TRIPS}, 0, 0,
			'acme/gallery.read', 'acme/gallery.edit', ${RESTORED_AT})`;
	await sql`UPDATE core.shortcuts SET shortcut = 'Mod+K'`;
	await sql`
		INSERT INTO core.override_approvals (kind, target, plugin, approved_at)
		VALUES ('view', 'acme/notes.boardView', ${GALLERY}, ${RESTORED_AT})`;
	await sql`
		UPDATE core.event_deliveries
		SET attempts = 5, dead_lettered_at = ${RESTORED_AT}, failure_reason = 'handler failed'`;
}

describe("restoring a Snapshot taken before migration 0075", () => {
	test("leaves the documents, shortcuts, override approvals and event deliveries of the plugin as they are and logs what it lacks", async () => {
		const database = await databaseBeforeSnapshotsHadAFormat();
		const { sql } = database;
		await galleryWithDocumentShortcutApprovalAndDelivery(database);
		const snapshot = await snapshotAsTakenBeforeItsFormat(sql);
		await migrateCoreSchema(
			migrationRunnerFor(database.url),
			CORE_MIGRATIONS_DIRECTORY,
			NOT_STOPPED,
		);
		await changeDocumentShortcutApprovalAndDelivery(sql);
		await sql`
			UPDATE core.plugins
			SET version = '1.0.0', digest = ${sha256Of(GALLERY_1)}, artifact = ${GALLERY_1},
				snapshot_to_restore = ${snapshot}::bigint
			WHERE publisher = 'acme' AND name = 'gallery'`;
		const { logger, entries } = recordingLogger(() => RESTORED_AT);

		await restorePluginSnapshots(sql, logger);

		expect({
			documents: [
				...(await sql`
					SELECT document.id, array_remove(
						array_agg(encode(updated.content, 'hex') ORDER BY updated.sequence), NULL) AS contents
					FROM core.collab_documents document
					LEFT JOIN core.collab_updates updated USING (document_id)
					GROUP BY document.id ORDER BY document.id`),
			],
			shortcuts: [...(await sql`SELECT command, shortcut FROM core.shortcuts`)],
			approvals: [
				...(await sql`SELECT target FROM core.override_approvals ORDER BY target`),
			],
			deliveries: [
				...(await sql`
					SELECT attempts, dead_lettered_at IS NOT NULL AS is_dead_lettered
					FROM core.event_deliveries`),
			],
			entries,
		}).toEqual({
			documents: [
				{ id: "dawn", contents: [] },
				{ id: "sunset", contents: ["01", "02"] },
			],
			shortcuts: [{ command: "acme/gallery.openPicture", shortcut: "Mod+K" }],
			approvals: [
				{ target: "acme/notes.boardView" },
				{ target: "acme/notes.noteView" },
			],
			deliveries: [{ attempts: 5, is_dead_lettered: true }],
			entries: [
				{
					level: "info",
					message: "plugin snapshot restored",
					time: RESTORED_AT.toISOString(),
					plugin: GALLERY,
					version: "1.0.0",
					takenAt: TAKEN_AT.toISOString(),
				},
				{
					level: "warn",
					message:
						"plugin snapshot restored without documents, shortcuts, override approvals and event deliveries",
					time: RESTORED_AT.toISOString(),
					plugin: GALLERY,
					version: "1.0.0",
					takenAt: TAKEN_AT.toISOString(),
				},
			],
		});
	});
});

const CURATOR = actorId("00000000-0000-4000-8000-0000000000a3");

const SUNSET = { plugin: GALLERY, type: "picture", id: "sunset" } as const;

function typedBody(text: string): Uint8Array {
	const doc = new Y.Doc();
	doc.getText("body").insert(0, text);
	return Y.encodeStateAsUpdate(doc);
}

type Tab = {
	readonly sync: CollabDocumentSync;
	readonly frames: readonly ServerFrame[];
	connect(): Promise<void>;
	settled(): Promise<void>;
};

function relayed(
	connection: RealtimeConnection,
	frame: ClientFrame,
): Promise<void> {
	if (frame.type === "open_document")
		return connection.openDocument(frame.workspace, frame.object, {
			stateVector: bytesOfBase64(frame.stateVector),
			documentId: frame.documentId ?? null,
		});
	if (frame.type === "edit_document")
		return connection.editDocument(
			frame.workspace,
			frame.object,
			bytesOfBase64(frame.update),
			frame.documentId ?? null,
		);
	throw new Error(`the tab sent the unexpected frame ${frame.type}`);
}

async function tabOfACurator({ harness, workspace }: Gallery): Promise<Tab> {
	await harness.sql`
		INSERT INTO core.users (id, name, password_hash, created_at)
		VALUES (${CURATOR}, 'curator', NULL, ${INSTALLED_AT})`;
	await grantMembership(harness.sql, {
		workspace: workspaceId(workspace),
		actor: { kind: "user", id: CURATOR },
		role: roleName("viewer"),
		createdAt: INSTALLED_AT,
	});
	const { logger } = recordingLogger();
	const sql = new SQL(harness.databaseUrl, { max: 2 });
	const hub = createRealtimeHub({
		sql,
		logger,
		setTimer: setSystemTimer,
		documents: createCollabStore({
			sql,
			events: registerEvents({ active: [CORE_EVENTS], notActive: [] }),
			startRolesGranting: () => new Set(["viewer"]),
			now: () => RESTORED_AT,
			newId: () => crypto.randomUUID(),
			eventsCommitted: () => {},
		}),
	});
	stops.unshift(async () => {
		await hub.stop();
		await sql.close();
	});
	const frames: ServerFrame[] = [];
	const handling: Promise<void>[] = [];
	let connection: RealtimeConnection | null = null;
	const sync = new CollabDocumentSync(
		{ workspace, object: SUNSET },
		(frame) => {
			if (connection !== null) handling.push(relayed(connection, frame));
		},
		() => {},
	);
	const settled = async () => {
		for (
			let next = handling.shift();
			next !== undefined;
			next = handling.shift()
		)
			await next;
	};
	return {
		sync,
		frames,
		connect: () => {
			connection?.close();
			const connected = hub.connect(
				{
					actor: { kind: "user", id: CURATOR },
					workspaces: ScopeList.UNLIMITED,
				},
				(frame) => {
					frames.push(frame);
					if (isDocumentFrame(frame)) sync.receive(frame);
				},
				logger,
			);
			connection = connected;
			handling.push(relayed(connected, sync.openFrame()));
			return settled();
		},
		settled,
	};
}

async function storedBodyOfSunset({ harness }: Gallery): Promise<string> {
	const rows = z.array(z.object({ content: z.instanceof(Uint8Array) })).parse([
		...(await harness.sql`
			SELECT updated.content FROM core.collab_updates updated
			JOIN core.collab_documents document USING (document_id)
			WHERE document.id = 'sunset'
			ORDER BY updated.sequence`),
	]);
	const doc = new Y.Doc();
	for (const { content } of rows) Y.applyUpdate(doc, content);
	return doc.getText("body").toString();
}

async function tabThatSawTheDocumentAfterTheSnapshot(): Promise<{
	readonly gallery: Gallery;
	readonly tab: Tab;
}> {
	const gallery = await startWithGalleryInVersion1();
	await bindDocument(gallery, "sunset", [typedBody("Snapshot")]);
	await updateToVersion2(gallery);
	const tab = await tabOfACurator(gallery);
	await tab.connect();
	tab.sync.doc.getText("body").insert(8, " edited");
	await tab.settled();
	await downgradeToVersion1(gallery);
	await restore(gallery);
	return { gallery, tab };
}

describe("a document a browser tab holds open while its plugin is downgraded", () => {
	test("keeps the content of the Snapshot when the tab opens it again after the restore, and brings the tab to that content", async () => {
		const { gallery, tab } = await tabThatSawTheDocumentAfterTheSnapshot();

		await tab.connect();

		expect(tab.sync.doc.getText("body").toString()).toBe("Snapshot");
		expect(await storedBodyOfSunset(gallery)).toBe("Snapshot");
	});

	test("refuses an edit the tab addressed to the document from before the restore and stores nothing of it", async () => {
		const { gallery, tab } = await tabThatSawTheDocumentAfterTheSnapshot();

		tab.sync.doc.getText("body").insert(0, "Stale ");
		await tab.settled();

		expect(tab.frames.at(-1)).toEqual({
			type: "document_refused",
			workspace: gallery.workspace,
			object: SUNSET,
			reason: "document_replaced",
		});
		expect(await storedBodyOfSunset(gallery)).toBe("Snapshot");
	});
});
