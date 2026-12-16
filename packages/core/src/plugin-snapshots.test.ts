import { afterEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { z } from "zod";
import { Secret } from "./config.ts";
import { readMigrations } from "./migration-files.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import {
	deleteDataOfUninstalledPlugins,
	queuePluginDataDeletion,
} from "./plugin-data-deletions.ts";
import {
	rememberStartedArtifacts,
	takePluginSnapshots,
} from "./plugin-snapshots.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateSchemas,
} from "./schema-migrations.ts";
import { CORE_SCHEMA } from "./schema-name.ts";
import {
	type OperationHarness,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { createFreshDatabase } from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const GALLERY = "acme/gallery";

const NOTES = "acme/notes";

const TAKEN_AT = new Date("2026-12-02T04:00:00.000Z");

const FIRST_MIGRATION_WITH_STARTED_DIGESTS =
	"0076_remember_the_started_artifact_of_plugins.sql";

const NOT_STOPPED = new AbortController().signal;

const INSTALLED_AT = new Date("2026-12-01T08:00:00.000Z");

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

async function startHarness(): Promise<OperationHarness> {
	const harness = await startOperationHarness({ plugins: [] });
	stops.push(harness.stop);
	return harness;
}

function artifactOf(version: string): Uint8Array {
	return new TextEncoder().encode(`artifact of ${version}`);
}

type Installed = {
	readonly plugin: string;
	readonly version: string;
	readonly replacedVersion: string | null;
	readonly isMarkedActive: boolean;
};

async function install(
	{ sql }: OperationHarness,
	{ plugin, version, replacedVersion, isMarkedActive }: Installed,
): Promise<void> {
	const [publisher, name] = plugin.split("/");
	const replaced =
		replacedVersion === null ? null : artifactOf(replacedVersion);
	await sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at,
			replaced_version, replaced_digest, replaced_artifact)
		VALUES (${publisher}, ${name}, ${version}, ${sha256Of(artifactOf(version))}, 'added',
			${isMarkedActive}, ${artifactOf(version)}, ${INSTALLED_AT},
			${replacedVersion}, ${replaced === null ? null : sha256Of(replaced)}, ${replaced})`;
	await start({ sql }, plugin, replacedVersion ?? version);
}

async function start(
	{ sql }: Pick<OperationHarness, "sql">,
	plugin: string,
	version: string,
): Promise<void> {
	await rememberStartedArtifacts(sql, [
		{ plugin, version, digest: sha256Of(artifactOf(version)) },
	]);
}

async function update(
	{ sql }: Pick<OperationHarness, "sql">,
	plugin: string,
	version: string,
): Promise<void> {
	const [publisher, name] = plugin.split("/");
	await sql`
		UPDATE core.plugins
		SET version = ${version}, digest = ${sha256Of(artifactOf(version))}, artifact = ${artifactOf(version)},
			replaced_version = COALESCE(replaced_version, version),
			replaced_digest = COALESCE(replaced_digest, digest),
			replaced_artifact = COALESCE(replaced_artifact, artifact)
		WHERE publisher = ${publisher} AND name = ${name}`;
}

async function giveDataToGalleryAndNotes(
	harness: OperationHarness,
): Promise<void> {
	const workspace = await harness.createWorkspace("Trips", []);
	await harness.sql.unsafe(`
		CREATE SCHEMA plugin_acme__gallery;
		CREATE TABLE plugin_acme__gallery.pictures (id serial PRIMARY KEY, title text NOT NULL);
		INSERT INTO plugin_acme__gallery.pictures (title) VALUES ('Sunset'), ('Dawn');
		CREATE SCHEMA plugin_acme__notes;
		CREATE TABLE plugin_acme__notes.notes (title text NOT NULL);
		INSERT INTO plugin_acme__notes.notes (title) VALUES ('Trip');
	`);
	await harness.sql`
		INSERT INTO core.migrations (schema_name, migration, applied_at) VALUES
			('plugin_acme__gallery', '0001_create_pictures.sql', ${INSTALLED_AT}),
			('plugin_acme__notes', '0001_create_notes.sql', ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title) VALUES
			(${GALLERY}, 'picture', 'sunset', ${workspace}, 'Sunset'),
			(${NOTES}, 'note', 'trip', ${workspace}, 'Trip')`;
	await harness.sql`
		INSERT INTO core.links (workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id) VALUES
			(${workspace}, ${NOTES}, 'note', 'trip', 'acme/notes.illustrated-by', ${GALLERY}, 'picture', 'sunset'),
			(${workspace}, ${GALLERY}, 'picture', 'sunset', 'acme/gallery.shown-in', ${NOTES}, 'note', 'trip')`;
	await harness.sql`
		INSERT INTO core.instance_setting_values (setting, value, set_at) VALUES
			('acme/gallery.columns', '3'::jsonb, ${INSTALLED_AT}),
			('acme/notes.font', '"serif"'::jsonb, ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.workspace_setting_values (workspace_id, setting, value, set_at) VALUES
			(${workspace}, 'acme/gallery.cover', '"sunset"'::jsonb, ${INSTALLED_AT}),
			(${workspace}, 'acme/notes.cover', '"trip"'::jsonb, ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.user_setting_values (actor_kind, actor_id, setting, value, set_at) VALUES
			('user', 'alice', 'acme/gallery.zoom', '2'::jsonb, ${INSTALLED_AT}),
			('user', 'alice', 'acme/notes.zoom', '1'::jsonb, ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.setting_locks (setting, locked_at) VALUES
			('acme/gallery.columns', ${INSTALLED_AT}),
			('acme/notes.font', ${INSTALLED_AT})`;
	await harness.sql`
		INSERT INTO core.jobs (id, name, payload, workspace_id, enqueued_at, next_attempt_at) VALUES
			(gen_random_uuid(), 'acme/gallery.compress', '{}'::jsonb, ${workspace}, ${INSTALLED_AT}, ${INSTALLED_AT})`;
}

function takeSnapshots(harness: OperationHarness) {
	const { logger, entries } = recordingLogger(() => TAKEN_AT);
	return takePluginSnapshots(harness.sql, { now: () => TAKEN_AT, logger }).then(
		() => entries,
	);
}

const snapshotRow = z.object({
	id: z.string(),
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	artifact: z.instanceof(Uint8Array),
	replaced_by_version: z.string(),
	taken_at: z.date(),
});

async function snapshotsOf({ sql }: OperationHarness, plugin: string) {
	return z.array(snapshotRow).parse(
		await sql`
			SELECT id::text, plugin, version, digest, artifact, replaced_by_version, taken_at
			FROM core.plugin_snapshots WHERE plugin = ${plugin} ORDER BY id`,
	);
}

const keptRow = z.object({ relation: z.string(), content: z.unknown() });

async function keptRowsOf({ sql }: OperationHarness, snapshot: string) {
	return z.array(keptRow).parse(
		await sql`
			SELECT relation, content FROM core.plugin_snapshot_rows
			WHERE snapshot_id = ${snapshot}::bigint
			ORDER BY relation, content::text`,
	);
}

async function replacedVersionOf(
	{ sql }: OperationHarness,
	plugin: string,
): Promise<string | null> {
	const [publisher, name] = plugin.split("/");
	const [row] = z
		.array(z.object({ replaced_version: z.string().nullable() }))
		.length(1)
		.parse(
			await sql`
				SELECT replaced_version FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}`,
		);
	return row?.replaced_version ?? null;
}

describe("taking a Snapshot of an updated plugin", () => {
	test("keeps the replaced version with its artifact, the rows of its schema and its rows in the core tables", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: true,
		});
		await giveDataToGalleryAndNotes(harness);

		await takeSnapshots(harness);

		const [snapshot] = await snapshotsOf(harness, GALLERY);
		expect(snapshot).toMatchObject({
			plugin: GALLERY,
			version: "1.0.0",
			digest: sha256Of(artifactOf("1.0.0")),
			artifact: artifactOf("1.0.0"),
			replaced_by_version: "2.0.0",
			taken_at: TAKEN_AT,
		});
		expect(await keptRowsOf(harness, snapshot?.id ?? "")).toMatchObject([
			{
				relation: "core.instance_setting_values",
				content: { setting: "acme/gallery.columns", value: 3 },
			},
			{ relation: "core.jobs", content: { name: "acme/gallery.compress" } },
			{
				relation: "core.links",
				content: { link_type: "acme/gallery.shown-in" },
			},
			{
				relation: "core.migrations",
				content: {
					schema_name: "plugin_acme__gallery",
					migration: "0001_create_pictures.sql",
				},
			},
			{
				relation: "core.objects",
				content: { plugin: GALLERY, id: "sunset" },
			},
			{
				relation: "core.setting_locks",
				content: { setting: "acme/gallery.columns" },
			},
			{
				relation: "core.user_setting_values",
				content: {
					actor_kind: "user",
					actor_id: "alice",
					setting: "acme/gallery.zoom",
					value: 2,
				},
			},
			{
				relation: "core.workspace_setting_values",
				content: { setting: "acme/gallery.cover", value: "sunset" },
			},
			{
				relation: "plugin_acme__gallery.pictures",
				content: { id: 1, title: "Sunset" },
			},
			{
				relation: "plugin_acme__gallery.pictures",
				content: { id: 2, title: "Dawn" },
			},
			{
				relation: "plugin_acme__gallery.pictures_id_seq",
				content: { last_value: 2, is_called: true },
			},
		]);
	});

	test("forgets the replaced version once the Snapshot is taken, so a second start takes none", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: true,
		});
		await takeSnapshots(harness);

		const entries = await takeSnapshots(harness);

		expect(await snapshotsOf(harness, GALLERY)).toHaveLength(1);
		expect(await replacedVersionOf(harness, GALLERY)).toBeNull();
		expect(entries).toEqual([]);
	});

	test("logs the Snapshot with plugin, replaced and new version", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: true,
		});

		const entries = await takeSnapshots(harness);

		expect(entries).toMatchObject([
			{
				level: "info",
				message: "plugin snapshot taken",
				plugin: GALLERY,
				version: "1.0.0",
				replacedBy: "2.0.0",
			},
		]);
	});

	test("takes none of a plugin that was not updated or that is marked inactive", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "1.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await install(harness, {
			plugin: NOTES,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: false,
		});

		await takeSnapshots(harness);

		expect({
			gallery: await snapshotsOf(harness, GALLERY),
			notes: await snapshotsOf(harness, NOTES),
			notesReplaced: await replacedVersionOf(harness, NOTES),
		}).toEqual({ gallery: [], notes: [], notesReplaced: "1.0.0" });
	});

	test("keeps the version that last migrated when the plugin was updated twice before a start", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "1.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await update(harness, GALLERY, "2.0.0");
		await update(harness, GALLERY, "3.0.0");

		await takeSnapshots(harness);

		expect(await snapshotsOf(harness, GALLERY)).toMatchObject([
			{ version: "1.0.0", replaced_by_version: "3.0.0" },
		]);
	});
});

describe("a replaced version that never started", () => {
	test("gets no Snapshot, so the newest Snapshot keeps the version that last started", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "3.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await update(harness, GALLERY, "4.0.0");
		await takeSnapshots(harness);
		await update(harness, GALLERY, "5.0.0");

		const entries = await takeSnapshots(harness);

		expect({
			snapshots: await snapshotsOf(harness, GALLERY),
			entries,
		}).toMatchObject({
			snapshots: [
				{
					version: "3.0.0",
					digest: sha256Of(artifactOf("3.0.0")),
					replaced_by_version: "4.0.0",
				},
			],
			entries: [],
		});
	});

	test("is forgotten, so the next update after a start gets a Snapshot of the version that started", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "3.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await update(harness, GALLERY, "4.0.0");
		await takeSnapshots(harness);
		await update(harness, GALLERY, "5.0.0");
		await takeSnapshots(harness);
		await start(harness, GALLERY, "5.0.0");
		await update(harness, GALLERY, "6.0.0");

		await takeSnapshots(harness);

		expect(await snapshotsOf(harness, GALLERY)).toMatchObject([
			{ version: "3.0.0", replaced_by_version: "4.0.0" },
			{
				version: "5.0.0",
				digest: sha256Of(artifactOf("5.0.0")),
				replaced_by_version: "6.0.0",
			},
		]);
	});

	test("of a plugin that never started gets no Snapshot, and the next update after its first start gets one of the version that started", async () => {
		const harness = await startHarness();
		await harness.sql`
			INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
			VALUES ('acme', 'gallery', '1.0.0', ${sha256Of(artifactOf("1.0.0"))}, 'added', true,
				${artifactOf("1.0.0")}, ${INSTALLED_AT})`;
		await update(harness, GALLERY, "2.0.0");
		await takeSnapshots(harness);
		await start(harness, GALLERY, "2.0.0");
		await update(harness, GALLERY, "3.0.0");

		await takeSnapshots(harness);

		expect(await snapshotsOf(harness, GALLERY)).toMatchObject([
			{
				version: "2.0.0",
				digest: sha256Of(artifactOf("2.0.0")),
				replaced_by_version: "3.0.0",
			},
		]);
	});
});

describe("a start that remembers its artifact after a later start", () => {
	test("leaves the version of the later start as started, so its replacement gets a Snapshot of it", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "3.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await update(harness, GALLERY, "4.0.0");
		await takeSnapshots(harness);
		await start(harness, GALLERY, "4.0.0");
		await start(harness, GALLERY, "3.0.0");
		await update(harness, GALLERY, "5.0.0");

		await takeSnapshots(harness);

		expect(await snapshotsOf(harness, GALLERY)).toMatchObject([
			{ version: "3.0.0", replaced_by_version: "4.0.0" },
			{
				version: "4.0.0",
				digest: sha256Of(artifactOf("4.0.0")),
				replaced_by_version: "5.0.0",
			},
		]);
	});
});

async function migrateCoreAround(
	seed: (sql: SQL) => Promise<void>,
): Promise<SQL> {
	const database = await createFreshDatabase();
	stops.push(database.drop);
	const migrations = await readMigrations(CORE_MIGRATIONS_DIRECTORY);
	const runner = {
		databaseUrl: new Secret(database.url),
		connectionTimeoutMs: 2_000,
		statementTimeoutMs: 5_000,
		logger: recordingLogger().logger,
	};
	const coreMigrationsBefore = migrations.filter(
		({ name }) => name < FIRST_MIGRATION_WITH_STARTED_DIGESTS,
	);
	const coreMigrationsSince = migrations.filter(
		({ name }) => name >= FIRST_MIGRATION_WITH_STARTED_DIGESTS,
	);
	await migrateSchemas(
		runner,
		[{ schema: CORE_SCHEMA, migrations: coreMigrationsBefore }],
		NOT_STOPPED,
	);
	await seed(database.sql);
	await migrateSchemas(
		runner,
		[{ schema: CORE_SCHEMA, migrations: coreMigrationsSince }],
		NOT_STOPPED,
	);
	return database.sql;
}

async function snapshotVersionsAfterStart(sql: SQL) {
	await takePluginSnapshots(sql, {
		now: () => TAKEN_AT,
		logger: recordingLogger().logger,
	});
	return [
		...(await sql`
			SELECT version, replaced_by_version FROM core.plugin_snapshots WHERE plugin = ${GALLERY}`),
	];
}

describe("a plugin updated before migration 0076", () => {
	test("gets the Snapshot of the replaced version at the next start", async () => {
		const sql = await migrateCoreAround(
			(seeding) => seeding`
				INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at,
					replaced_version, replaced_digest, replaced_artifact)
				VALUES ('acme', 'gallery', '2.0.0', ${sha256Of(artifactOf("2.0.0"))}, 'added', true,
					${artifactOf("2.0.0")}, ${INSTALLED_AT},
					'1.0.0', ${sha256Of(artifactOf("1.0.0"))}, ${artifactOf("1.0.0")})`,
		);

		expect(await snapshotVersionsAfterStart(sql)).toEqual([
			{ version: "1.0.0", replaced_by_version: "2.0.0" },
		]);
	});
});

describe("a plugin without a pending update before migration 0076", () => {
	test.each([
		["marked active", true],
		["marked inactive", false],
	])(
		"%s gets no Snapshot of its version when updated before a start loaded it",
		async (_, isMarkedActive) => {
			const sql = await migrateCoreAround(
				(seeding) => seeding`
				INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
				VALUES ('acme', 'gallery', '4.0.0', ${sha256Of(artifactOf("4.0.0"))}, 'added', ${isMarkedActive},
					${artifactOf("4.0.0")}, ${INSTALLED_AT})`,
			);
			await update({ sql }, GALLERY, "5.0.0");
			await sql`UPDATE core.plugins SET active = true`;

			expect(await snapshotVersionsAfterStart(sql)).toEqual([]);
		},
	);
});

describe("the Snapshots of a plugin", () => {
	test("are the last three; an older one goes with its rows", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "1.0.0",
			replacedVersion: null,
			isMarkedActive: true,
		});
		await giveDataToGalleryAndNotes(harness);
		for (const version of ["2.0.0", "3.0.0", "4.0.0"]) {
			await update(harness, GALLERY, version);
			await takeSnapshots(harness);
			await start(harness, GALLERY, version);
		}
		const [oldest] = await snapshotsOf(harness, GALLERY);
		await update(harness, GALLERY, "5.0.0");

		await takeSnapshots(harness);

		expect(
			(await snapshotsOf(harness, GALLERY)).map(({ version }) => version),
		).toEqual(["2.0.0", "3.0.0", "4.0.0"]);
		expect(await keptRowsOf(harness, oldest?.id ?? "")).toEqual([]);
	});

	test("go with the data of the plugin when it is uninstalled with its data", async () => {
		const harness = await startHarness();
		await install(harness, {
			plugin: GALLERY,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: true,
		});
		await install(harness, {
			plugin: NOTES,
			version: "2.0.0",
			replacedVersion: "1.0.0",
			isMarkedActive: true,
		});
		await takeSnapshots(harness);
		await harness.sql`DELETE FROM core.plugins WHERE publisher = 'acme' AND name = 'gallery'`;
		await queuePluginDataDeletion(harness.sql, GALLERY, TAKEN_AT);

		await deleteDataOfUninstalledPlugins(harness.sql, recordingLogger().logger);

		expect({
			gallery: await snapshotsOf(harness, GALLERY),
			notes: (await snapshotsOf(harness, NOTES)).length,
		}).toEqual({ gallery: [], notes: 1 });
	});
});
