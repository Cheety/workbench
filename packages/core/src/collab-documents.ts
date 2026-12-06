import {
	type Collab,
	type CollabReader,
	collabDocumentChanged,
	type ObjectKey,
	type OperationKind,
	type Sql,
} from "@workbench/sdk";
import type { SQL } from "bun";
import * as Y from "yjs";
import { z } from "zod";
import { recordEventFor } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import { objectKey } from "./object-register.ts";
import { CORE_OWNER_NAME } from "./owner.ts";
import { quote } from "./quote.ts";
import type { AddressedObject } from "./realtime-frames.ts";
import { statementsIn } from "./transaction-statements.ts";

/** The most bytes of updates the core stores for one collab document. */
export const MAX_COLLAB_DOCUMENT_BYTES = 8 * 1024 * 1024;

/** Opening a document with more stored updates merges them into one. */
const COMPACTED_AFTER_UPDATES = 100;

export class CollabBoundByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} bound a collab document; only a mutation binds them`,
		);
		this.name = "CollabBoundByQueryError";
	}
}

export class UnregisteredCollabObjectError extends Error {
	constructor(plugin: string, object: ObjectKey) {
		super(
			`plugin ${quote(plugin)} bound a collab document to the object ${quote(`${object.type} ${object.id}`)}, which it has not registered in the workspace`,
		);
		this.name = "UnregisteredCollabObjectError";
	}
}

export class InvalidCollabObjectError extends Error {
	constructor(plugin: string) {
		super(
			`plugin ${quote(plugin)} named a collab document by an invalid object key`,
		);
		this.name = "InvalidCollabObjectError";
	}
}

export type CollabCall = {
	readonly transaction: Sql;
	readonly plugin: string;
	readonly workspace: string;
	readonly operation: string;
	readonly kind: OperationKind;
	readonly now: () => Date;
};

const CAN_BIND: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

function validKey(plugin: string, object: ObjectKey): ObjectKey {
	const parsed = objectKey.safeParse(object);
	if (!parsed.success) throw new InvalidCollabObjectError(plugin);
	return parsed.data;
}

export function collabOf(call: CollabCall): Collab {
	return {
		bind: async (object) => {
			if (!CAN_BIND[call.kind])
				throw new CollabBoundByQueryError(call.operation);
			const { type, id } = validKey(call.plugin, object);
			const registered = await call.transaction`
				SELECT 1 FROM core.objects
				WHERE plugin = ${call.plugin} AND type = ${type} AND id = ${id}
					AND workspace_id = ${call.workspace}
				FOR SHARE`;
			if (registered.length === 0)
				throw new UnregisteredCollabObjectError(call.plugin, { type, id });
			await call.transaction`
				INSERT INTO core.collab_documents (plugin, type, id, workspace_id, bound_at)
				VALUES (${call.plugin}, ${type}, ${id}, ${call.workspace}, ${call.now()})
				ON CONFLICT (plugin, type, id) DO NOTHING`;
		},
	};
}

const storedUpdate = z.object({ content: z.instanceof(Uint8Array) });

const documentRow = z.object({ document_id: z.string() });

/** The key of a bound document in `core.collab_documents`, as Postgres returns a bigint. */
type DocumentId = string;

function documentIdOf(rows: readonly unknown[]): DocumentId | null {
	const [row] = z.array(documentRow).parse(rows);
	return row === undefined ? null : row.document_id;
}

async function findDocumentId(
	sql: Sql,
	{ workspace, object }: AddressedObject,
): Promise<DocumentId | null> {
	return documentIdOf(
		await sql`
			SELECT document_id::text FROM core.collab_documents
			WHERE plugin = ${object.plugin} AND type = ${object.type} AND id = ${object.id}
				AND workspace_id = ${workspace}`,
	);
}

/** Locks the row of a bound document until the transaction ends, so that its updates do not change meanwhile. */
async function lockDocument(
	transaction: SQL,
	{ workspace, object }: AddressedObject,
): Promise<DocumentId | null> {
	return documentIdOf(
		await transaction`
			SELECT document_id::text FROM core.collab_documents
			WHERE plugin = ${object.plugin} AND type = ${object.type} AND id = ${object.id}
				AND workspace_id = ${workspace}
			FOR UPDATE`,
	);
}

async function storedUpdatesOf(
	sql: Sql,
	document: DocumentId,
): Promise<Uint8Array[]> {
	const rows = await sql`
		SELECT content FROM core.collab_updates
		WHERE document_id = ${document}::bigint
		ORDER BY sequence`;
	return z
		.array(storedUpdate)
		.parse(rows)
		.map(({ content }) => content);
}

export type CollabReaderCall = {
	readonly sql: Sql;
	readonly plugin: string;
	readonly workspace: string;
};

export function collabReaderOf({
	sql,
	plugin,
	workspace,
}: CollabReaderCall): CollabReader {
	return {
		findDocument: async (object) => {
			const { type, id } = validKey(plugin, object);
			const document = await findDocumentId(sql, {
				workspace,
				object: { plugin, type, id },
			});
			if (document === null) return null;
			const doc = new Y.Doc();
			Y.applyUpdate(doc, Y.mergeUpdates(await storedUpdatesOf(sql, document)));
			return doc;
		},
	};
}

export type OpenedCollabDocument = {
	/** What a client with the given state vector misses, as one Yjs update. */
	readonly update: Uint8Array;
	/** The state vector of the stored document. */
	readonly stateVector: Uint8Array;
};

export type CollabEdit = "stored" | "document_not_found" | "document_full";

export type CollabStore = {
	/** The state of a bound document, or `null` if none is bound to the object in the workspace. */
	open(
		document: AddressedObject,
		stateVector: Uint8Array,
	): Promise<OpenedCollabDocument | null>;
	edit(document: AddressedObject, update: Uint8Array): Promise<CollabEdit>;
};

export type CollabStoreOptions = {
	readonly sql: SQL;
	readonly events: EventRegistry;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly eventsCommitted: () => void;
};

/**
 * Whether Yjs can read the bytes as `decode` expects them. Yjs and lib0 throw
 * a plain `Error` (or `RangeError`) of no particular class for bytes they
 * cannot read, so any `Error` means unreadable; anything else is a bug and
 * goes on.
 */
function isReadableBy(
	decode: (bytes: Uint8Array) => unknown,
	bytes: Uint8Array,
): boolean {
	try {
		decode(bytes);
		return true;
	} catch (error) {
		if (error instanceof Error) return false;
		throw error;
	}
}

export function isValidUpdate(update: Uint8Array): boolean {
	return isReadableBy(Y.decodeUpdate, update);
}

export function isValidStateVector(stateVector: Uint8Array): boolean {
	return isReadableBy(Y.decodeStateVector, stateVector);
}

const sequenceRow = z.object({ sequence: z.string() });

export function createCollabStore(options: CollabStoreOptions): CollabStore {
	const { sql } = options;
	const compact = async (
		transaction: SQL,
		document: DocumentId,
		merged: Uint8Array,
	) => {
		const [latest] = z.array(sequenceRow).parse(
			await transaction`
				SELECT max(sequence)::text AS sequence FROM core.collab_updates
				WHERE document_id = ${document}::bigint`,
		);
		if (latest === undefined) return;
		await transaction`
			DELETE FROM core.collab_updates
			WHERE document_id = ${document}::bigint AND sequence <= ${latest.sequence}::bigint`;
		await transaction`
			INSERT INTO core.collab_updates (document_id, content, stored_at)
			VALUES (${document}::bigint, ${merged}, ${options.now()})`;
		await transaction`
			UPDATE core.collab_documents SET stored_bytes = ${merged.byteLength}
			WHERE document_id = ${document}::bigint`;
	};

	return {
		open: (addressed, stateVector) =>
			sql.begin(async (transaction) => {
				const document = await lockDocument(transaction, addressed);
				if (document === null) return null;
				const updates = await storedUpdatesOf(
					statementsIn(transaction),
					document,
				);
				const merged = Y.mergeUpdates(updates);
				if (updates.length > COMPACTED_AFTER_UPDATES)
					await compact(transaction, document, merged);
				return {
					update: Y.diffUpdate(merged, stateVector),
					stateVector: Y.encodeStateVectorFromUpdate(merged),
				};
			}),
		edit: async (addressed, update) => {
			const { workspace, object } = addressed;
			const outcome = await sql.begin(async (transaction) => {
				const document = await lockDocument(transaction, addressed);
				if (document === null) return "document_not_found";
				const reserved = await transaction`
					UPDATE core.collab_documents
					SET stored_bytes = stored_bytes + ${update.byteLength}
					WHERE document_id = ${document}::bigint
						AND stored_bytes + ${update.byteLength} <= ${MAX_COLLAB_DOCUMENT_BYTES}
					RETURNING 1`;
				if (reserved.length === 0) return "document_full";
				await transaction`
					INSERT INTO core.collab_updates (document_id, content, stored_at)
					VALUES (${document}::bigint, ${update}, ${options.now()})`;
				await recordEventFor(
					statementsIn(transaction),
					options.events,
					{
						id: options.newId(),
						publisher: CORE_OWNER_NAME,
						definition: collabDocumentChanged,
						payload: { type: object.type, id: object.id },
						occurredAt: options.now(),
						workspace,
					},
					object.plugin,
				);
				return "stored";
			});
			if (outcome === "stored") options.eventsCommitted();
			return outcome;
		},
	};
}
