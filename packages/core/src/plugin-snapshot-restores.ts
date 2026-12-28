import type { Sql } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import type { ArtifactRejection } from "./artifact-archive.ts";
import type { Logger } from "./logger.ts";
import type { Migration } from "./migration-files.ts";
import { migrationsInArtifact } from "./plugin-artifacts.ts";
import { findDependentsOutside } from "./plugin-data-deletions.ts";
import {
	isPluginId,
	ownedNamePrefix,
	type PluginId,
	pluginIdParts,
	pluginSchemaName,
} from "./plugin-id.ts";
import type { SnapshotFormat } from "./plugin-snapshots.ts";
import { quote } from "./quote.ts";
import type { SchemaName } from "./schema-name.ts";

class PluginSnapshotNotRestorableError extends Error {
	readonly plugin: PluginId;

	constructor(plugin: PluginId, reason: string) {
		super(
			`the Snapshot of plugin ${quote(plugin)} is not restored, because ${reason}`,
		);
		this.name = "PluginSnapshotNotRestorableError";
		this.plugin = plugin;
	}
}

const queuedPlugin = z.object({ plugin: z.string().refine(isPluginId) });

const queuedSnapshot = z.object({
	id: z.string(),
	version: z.string(),
	artifact: z.instanceof(Uint8Array),
	taken_at: z.date(),
	format: z.union([
		z.literal(1),
		z.literal(2),
	]) satisfies z.ZodType<SnapshotFormat>,
});

type QueuedSnapshot = z.infer<typeof queuedSnapshot>;

const keptMigration = z.object({ migration: z.string() });

const keptRelation = z.object({ relation: z.string() });

const schemaRelation = z.object({
	relation: z.string(),
	qualified: z.string(),
	is_sequence: z.boolean(),
	columns: z.array(z.string()),
	references: z.array(z.string()),
});

type SchemaRelation = z.infer<typeof schemaRelation>;

// The core tables whose kept rows the restore inserts whole, every column
// from the Snapshot.
const WHOLE_ROW_CORE_TABLES = [
	"migrations",
	"objects",
	"links",
	"instance_setting_values",
	"workspace_setting_values",
	"user_setting_values",
	"setting_locks",
	"jobs",
	"shortcuts",
] as const;

type WholeRowCoreTable = (typeof WHOLE_ROW_CORE_TABLES)[number];

// The core tables whose rows the restore inserts with named columns: those it
// fills from the Snapshot, and those it fills otherwise.
const NAMED_COLUMN_CORE_TABLES = {
	collab_documents: {
		fromSnapshot: [
			"plugin",
			"type",
			"id",
			"workspace_id",
			"stored_bytes",
			"stored_updates",
			"read_right",
			"edit_right",
			"bound_at",
		],
		fromRestore: [],
	},
	collab_updates: {
		fromSnapshot: ["sequence", "content", "stored_at"],
		fromRestore: ["document_id"],
	},
} as const satisfies Record<
	string,
	{
		readonly fromSnapshot: readonly string[];
		readonly fromRestore: readonly string[];
	}
>;

type CoreTable =
	| WholeRowCoreTable
	| keyof typeof NAMED_COLUMN_CORE_TABLES
	| "event_deliveries";

export async function restorePluginSnapshots(
	sql: SQL,
	logger: Logger,
): Promise<void> {
	const queued = z.array(queuedPlugin).parse(
		await sql`
			SELECT publisher || '/' || name AS plugin FROM core.plugins
			WHERE snapshot_to_restore IS NOT NULL
			ORDER BY publisher, name`,
	);
	for (const { plugin } of queued) {
		const restored = await sql.begin((transaction) =>
			restoreSnapshot(transaction, plugin),
		);
		if (restored === undefined) continue;
		const fields = {
			plugin,
			version: restored.version,
			takenAt: restored.taken_at.toISOString(),
		};
		logger.info("plugin snapshot restored", fields);
		switch (restored.format) {
			case 1:
				logger.warn(
					"plugin snapshot restored without documents, shortcuts, override approvals and event deliveries",
					fields,
				);
				break;
			case 2:
				break;
		}
	}
}

async function restoreSnapshot(
	sql: SQL,
	plugin: PluginId,
): Promise<QueuedSnapshot | undefined> {
	const { publisher, name } = pluginIdParts(plugin);
	const [snapshot] = z
		.array(queuedSnapshot)
		.max(1)
		.parse(
			await sql`
				SELECT snapshot.id::text, snapshot.version, snapshot.artifact, snapshot.taken_at,
					snapshot.format
				FROM core.plugins installed
				JOIN core.plugin_snapshots snapshot ON snapshot.id = installed.snapshot_to_restore
				WHERE installed.publisher = ${publisher} AND installed.name = ${name}
				FOR UPDATE OF installed`,
		);
	if (snapshot === undefined) return undefined;
	const schema = pluginSchemaName(plugin);
	const obstacles = await findRestoreObstacles(sql, plugin, snapshot.id);
	if (obstacles.length > 0)
		throw new PluginSnapshotNotRestorableError(plugin, obstacles.join("; "));
	await rebuildSchema(sql, plugin, schema, snapshot);
	await restoreSchemaRows(sql, plugin, schema, snapshot.id);
	await restoreCoreRows(sql, plugin, schema, snapshot.id);
	switch (snapshot.format) {
		case 1:
			break;
		case 2:
			await restoreDocuments(sql, plugin, snapshot.id);
			await restoreShortcuts(sql, plugin, snapshot.id);
			await withdrawOverrideApprovalsSince(sql, plugin, snapshot.id);
			await reopenUndeliveredEvents(sql, plugin, snapshot.id);
			break;
	}
	await sql`
		UPDATE core.plugins
		SET snapshot_to_restore = NULL,
			started_digest = (
				SELECT digest FROM core.plugin_snapshots WHERE id = ${snapshot.id}::bigint)
		WHERE publisher = ${publisher} AND name = ${name}`;
	return snapshot;
}

const unfilledColumn = z.object({ column: z.string() });

// A table without from_snapshot gets every column from the Snapshot.
const RESTORED_CORE_TABLES = JSON.stringify([
	...WHOLE_ROW_CORE_TABLES.map((table) => ({
		table_name: table,
		from_restore: [],
	})),
	...Object.entries(NAMED_COLUMN_CORE_TABLES).map(
		([table, { fromSnapshot, fromRestore }]) => ({
			table_name: table,
			from_snapshot: fromSnapshot,
			from_restore: fromRestore,
		}),
	),
]);

/**
 * Names what keeps the Snapshot from being restored now, besides its artifact:
 * objects outside the schema of the plugin that depend on it, and NOT NULL
 * columns of a core table the restore inserts rows of that would get no value:
 * a column it fills from the Snapshot that a kept row lacks or holds null in,
 * or one it does not fill that has neither a default nor an identity. Empty when nothing does.
 * Both can change until the restore runs.
 */
export async function findRestoreObstacles(
	sql: Sql,
	plugin: PluginId,
	snapshot: string,
): Promise<readonly string[]> {
	const obstacles: string[] = [];
	const dependents = await findDependentsOutside(sql, pluginSchemaName(plugin));
	if (dependents.length > 0)
		obstacles.push(
			`objects outside its schema depend on it: ${dependents.join("; ")}`,
		);
	// jsonb_populate_record turns a key the Snapshot lacks into NULL, whatever
	// the default of the column, as it does a JSON null.
	const unfilled = z
		.array(unfilledColumn)
		.parse(
			await sql`
				SELECT 'core.' || core_table.table_name || '.' || attribute.attname AS column
				FROM jsonb_to_recordset(${RESTORED_CORE_TABLES}::text::jsonb)
					AS core_table (table_name text, from_snapshot jsonb, from_restore jsonb)
				JOIN pg_attribute attribute
					ON attribute.attrelid = format('core.%I', core_table.table_name)::regclass
				WHERE attribute.attnum > 0 AND NOT attribute.attisdropped AND attribute.attnotnull
					AND NOT core_table.from_restore ? attribute.attname
					AND EXISTS (
						SELECT FROM core.plugin_snapshot_rows kept
						WHERE kept.snapshot_id = ${snapshot}::bigint
							AND kept.relation = 'core.' || core_table.table_name
							AND CASE
								WHEN core_table.from_snapshot IS NULL
									OR core_table.from_snapshot ? attribute.attname
								THEN coalesce(kept.content -> attribute.attname, 'null'::jsonb) = 'null'::jsonb
								ELSE NOT (attribute.atthasdef OR attribute.attidentity <> ''
									OR attribute.attgenerated <> '')
							END)
				ORDER BY 1`,
		)
		.map(({ column }) => column);
	if (unfilled.length > 0)
		obstacles.push(
			`the core columns ${unfilled.map(quote).join(", ")} are NOT NULL, but the Snapshot holds no value for them`,
		);
	return obstacles;
}

async function rebuildSchema(
	sql: SQL,
	plugin: PluginId,
	schema: SchemaName,
	snapshot: QueuedSnapshot,
): Promise<void> {
	const restorable = await migrationsToRestore(sql, plugin, snapshot);
	switch (restorable.kind) {
		case "invalid":
		case "unsafe":
			throw new PluginSnapshotNotRestorableError(plugin, restorable.message);
		case "read":
			break;
	}
	const { migrations, missing } = restorable;
	if (missing.length > 0)
		throw new PluginSnapshotNotRestorableError(
			plugin,
			`the artifact of version ${snapshot.version} lacks the applied migrations ${missing.map(quote).join(", ")}`,
		);
	await sql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
	await sql.unsafe(`CREATE SCHEMA "${schema}"`);
	for (const migration of migrations) {
		await sql.unsafe(`SET LOCAL search_path TO "${schema}"`);
		await sql.unsafe(migration.sql);
	}
	await sql.unsafe("SET LOCAL search_path TO DEFAULT");
}

type SnapshotArtifact = {
	readonly id: string;
	readonly version: string;
	readonly artifact: Uint8Array;
};

type MigrationsToRestore =
	| {
			readonly kind: "read";
			readonly migrations: readonly Migration[];
			readonly missing: readonly string[];
	  }
	| ArtifactRejection;

export async function migrationsToRestore(
	sql: Sql,
	plugin: PluginId,
	snapshot: SnapshotArtifact,
): Promise<MigrationsToRestore> {
	const applied = z
		.array(keptMigration)
		.parse(
			await sql`
				SELECT content->>'migration' AS migration FROM core.plugin_snapshot_rows
				WHERE snapshot_id = ${snapshot.id}::bigint AND relation = 'core.migrations'`,
		)
		.map(({ migration }) => migration);
	const inArtifact = await migrationsInArtifact(snapshot.artifact, {
		pluginId: plugin,
		version: snapshot.version,
	});
	switch (inArtifact.kind) {
		case "invalid":
		case "unsafe":
			return inArtifact;
		case "verified": {
			const migrations = inArtifact.migrations.filter(({ name }) =>
				applied.includes(name),
			);
			const missing = applied.filter(
				(name) => !migrations.some((migration) => migration.name === name),
			);
			return { kind: "read", migrations, missing };
		}
	}
}

async function restoreSchemaRows(
	sql: SQL,
	plugin: PluginId,
	schema: SchemaName,
	snapshot: string,
): Promise<void> {
	const relations = z.array(schemaRelation).parse(
		await sql`
			SELECT namespace.nspname || '.' || class.relname AS relation,
				format('%I.%I', namespace.nspname, class.relname) AS qualified,
				class.relkind = 'S' AS is_sequence,
				ARRAY(
					SELECT format('%I', attribute.attname) FROM pg_attribute attribute
					WHERE attribute.attrelid = class.oid AND attribute.attnum > 0
						AND NOT attribute.attisdropped AND attribute.attgenerated = ''
					ORDER BY attribute.attnum) AS columns,
				ARRAY(
					SELECT DISTINCT namespace.nspname || '.' || referenced.relname
					FROM pg_constraint constraint_
					JOIN pg_class referenced ON referenced.oid = constraint_.confrelid
					WHERE constraint_.conrelid = class.oid AND constraint_.contype = 'f'
						AND referenced.oid <> class.oid
						AND referenced.relnamespace = class.relnamespace) AS references
			FROM pg_class class
			JOIN pg_namespace namespace ON namespace.oid = class.relnamespace
			WHERE namespace.nspname = ${schema} AND class.relkind IN ('r', 'S')
			ORDER BY class.relname`,
	);
	const kept = z
		.array(keptRelation)
		.parse(
			await sql`
				SELECT DISTINCT relation FROM core.plugin_snapshot_rows
				WHERE snapshot_id = ${snapshot}::bigint AND starts_with(relation, ${`${schema}.`})`,
		)
		.map(({ relation }) => relation);
	const lost = kept.filter(
		(relation) => !relations.some((found) => found.relation === relation),
	);
	if (lost.length > 0)
		throw new PluginSnapshotNotRestorableError(
			plugin,
			`its migrations do not create ${lost.map(quote).join(", ")}`,
		);
	const tables = relations.filter(({ is_sequence }) => !is_sequence);
	if (tables.length > 0)
		await sql.unsafe(
			`TRUNCATE ${tables.map(({ qualified }) => qualified).join(", ")}`,
		);
	for (const table of inInsertOrder(plugin, tables))
		await sql.unsafe(
			`INSERT INTO ${table.qualified} (${table.columns.join(", ")}) OVERRIDING SYSTEM VALUE
			SELECT ${table.columns.map((column) => `restored.${column}`).join(", ")}
			FROM core.plugin_snapshot_rows kept
			CROSS JOIN LATERAL jsonb_populate_record(NULL::${table.qualified}, kept.content) restored
			WHERE kept.snapshot_id = $1::bigint AND kept.relation = $2`,
			[snapshot, table.relation],
		);
	for (const sequence of relations.filter(({ is_sequence }) => is_sequence))
		await sql`
			SELECT setval(${sequence.qualified}::regclass, (content->>'last_value')::bigint,
				(content->>'is_called')::boolean)
			FROM core.plugin_snapshot_rows
			WHERE snapshot_id = ${snapshot}::bigint AND relation = ${sequence.relation}`;
}

function inInsertOrder(
	plugin: PluginId,
	tables: readonly SchemaRelation[],
): readonly SchemaRelation[] {
	const ordered: SchemaRelation[] = [];
	let remaining = [...tables];
	while (remaining.length > 0) {
		const ready = remaining.filter(({ references }) =>
			references.every((referenced) =>
				ordered.some(({ relation }) => relation === referenced),
			),
		);
		if (ready.length === 0)
			throw new PluginSnapshotNotRestorableError(
				plugin,
				`the foreign keys between ${remaining.map(({ relation }) => quote(relation)).join(", ")} form a cycle`,
			);
		ordered.push(...ready);
		remaining = remaining.filter((table) => !ready.includes(table));
	}
	return ordered;
}

function insertKeptRows(table: WholeRowCoreTable): string {
	return `INSERT INTO core.${table} ${keptRows(table)}`;
}

function keptRows(table: CoreTable): string {
	return `SELECT restored.* FROM core.plugin_snapshot_rows kept
		CROSS JOIN LATERAL jsonb_populate_record(NULL::core.${table}, kept.content) restored
		WHERE kept.snapshot_id = $1::bigint AND kept.relation = 'core.${table}'`;
}

const IN_EXISTING_WORKSPACE =
	"EXISTS (SELECT FROM core.workspaces WHERE id = restored.workspace_id)";

const OF_EXISTING_USER =
	"(restored.actor_kind <> 'user' OR EXISTS (SELECT FROM core.users WHERE id::text = restored.actor_id))";

const BETWEEN_EXISTING_OBJECTS = `
	EXISTS (
		SELECT FROM core.objects object
		WHERE (object.plugin, object.type, object.id, object.workspace_id)
			= (restored.from_plugin, restored.from_type, restored.from_id, restored.workspace_id))
	AND EXISTS (
		SELECT FROM core.objects object
		WHERE (object.plugin, object.type, object.id, object.workspace_id)
			= (restored.to_plugin, restored.to_type, restored.to_id, restored.workspace_id))`;

async function restoreCoreRows(
	sql: SQL,
	plugin: PluginId,
	schema: SchemaName,
	snapshot: string,
): Promise<void> {
	const prefix = ownedNamePrefix(plugin);
	const insert = (statement: string) => sql.unsafe(statement, [snapshot]);
	await sql`DELETE FROM core.migrations WHERE schema_name = ${schema}`;
	await insert(insertKeptRows("migrations"));
	await sql`
		DELETE FROM core.objects current
		WHERE current.plugin = ${plugin}
			AND NOT EXISTS (
				SELECT FROM core.plugin_snapshot_rows kept
				WHERE kept.snapshot_id = ${snapshot}::bigint AND kept.relation = 'core.objects'
					AND kept.content->>'type' = current.type AND kept.content->>'id' = current.id)`;
	await insert(
		`${insertKeptRows("objects")} AND ${IN_EXISTING_WORKSPACE}
		ON CONFLICT (plugin, type, id) DO UPDATE SET title = EXCLUDED.title`,
	);
	await sql`DELETE FROM core.links WHERE starts_with(link_type, ${prefix})`;
	await insert(`${insertKeptRows("links")} AND ${BETWEEN_EXISTING_OBJECTS}`);
	await sql`DELETE FROM core.instance_setting_values WHERE starts_with(setting, ${prefix})`;
	await insert(insertKeptRows("instance_setting_values"));
	await sql`DELETE FROM core.workspace_setting_values WHERE starts_with(setting, ${prefix})`;
	await insert(
		`${insertKeptRows("workspace_setting_values")} AND ${IN_EXISTING_WORKSPACE}`,
	);
	await sql`DELETE FROM core.user_setting_values WHERE starts_with(setting, ${prefix})`;
	await insert(
		`${insertKeptRows("user_setting_values")} AND ${OF_EXISTING_USER}`,
	);
	await sql`DELETE FROM core.setting_locks WHERE starts_with(setting, ${prefix})`;
	await insert(insertKeptRows("setting_locks"));
	await sql`DELETE FROM core.jobs WHERE starts_with(name, ${prefix})`;
	await insert(
		`${insertKeptRows("jobs")}
		AND (restored.workspace_id IS NULL OR ${IN_EXISTING_WORKSPACE})`,
	);
}

// A restored document gets a new document_id, so that a client holding the
// state of the replaced one learns of the replacement (ADR-0081).
async function restoreDocuments(
	sql: SQL,
	plugin: PluginId,
	snapshot: string,
): Promise<void> {
	await sql`DELETE FROM core.collab_documents WHERE plugin = ${plugin}`;
	const documents = NAMED_COLUMN_CORE_TABLES.collab_documents.fromSnapshot;
	await sql.unsafe(
		`INSERT INTO core.collab_documents (${documents.join(", ")})
		SELECT ${documents.map((column) => `kept_document.${column}`).join(", ")}
		FROM (${keptRows("collab_documents")}) kept_document
		WHERE EXISTS (
			SELECT FROM core.objects object
			WHERE (object.plugin, object.type, object.id, object.workspace_id)
				= (kept_document.plugin, kept_document.type, kept_document.id, kept_document.workspace_id))`,
		[snapshot],
	);
	const updates = NAMED_COLUMN_CORE_TABLES.collab_updates.fromSnapshot;
	await sql.unsafe(
		`INSERT INTO core.collab_updates (document_id, ${updates.join(", ")}) OVERRIDING SYSTEM VALUE
		SELECT document.document_id, ${updates.map((column) => `kept_update.${column}`).join(", ")}
		FROM (${keptRows("collab_updates")}) kept_update
		JOIN (${keptRows("collab_documents")}) kept_document USING (document_id)
		JOIN core.collab_documents document
			ON (document.plugin, document.type, document.id)
				= (kept_document.plugin, kept_document.type, kept_document.id)`,
		[snapshot],
	);
}

async function restoreShortcuts(
	sql: SQL,
	plugin: PluginId,
	snapshot: string,
): Promise<void> {
	await sql`DELETE FROM core.shortcuts WHERE starts_with(command, ${ownedNamePrefix(plugin)})`;
	// A key that a command of another plugin took since stays with that command.
	await sql.unsafe(
		`${insertKeptRows("shortcuts")} AND ${OF_EXISTING_USER}
		ON CONFLICT DO NOTHING`,
		[snapshot],
	);
}

async function withdrawOverrideApprovalsSince(
	sql: SQL,
	plugin: PluginId,
	snapshot: string,
): Promise<void> {
	await sql`
		DELETE FROM core.override_approvals current
		WHERE current.plugin = ${plugin}
			AND NOT EXISTS (
				SELECT FROM core.plugin_snapshot_rows kept
				WHERE kept.snapshot_id = ${snapshot}::bigint AND kept.relation = 'core.override_approvals'
					AND kept.content->>'kind' = current.kind AND kept.content->>'target' = current.target
					AND kept.content->>'plugin' = current.plugin)`;
}

async function reopenUndeliveredEvents(
	sql: SQL,
	plugin: PluginId,
	snapshot: string,
): Promise<void> {
	// A delivery delivered since stays delivered: its handler ran, so delivering
	// the event again could repeat effects outside the database (ADR-0081).
	await sql.unsafe(
		`UPDATE core.event_deliveries current
		SET attempts = restored.attempts, next_attempt_at = restored.next_attempt_at,
			delivered_at = restored.delivered_at, dead_lettered_at = restored.dead_lettered_at,
			failure_reason = restored.failure_reason
		FROM (${keptRows("event_deliveries")}) restored
		WHERE current.subscriber = $2 AND current.delivered_at IS NULL
			AND (current.event_id, current.subscriber) = (restored.event_id, restored.subscriber)`,
		[snapshot, plugin],
	);
}
