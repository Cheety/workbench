import {
	type Actor,
	type Collab,
	type CollabReader,
	type CollabRights,
	collabDocumentChanged,
	type ObjectKey,
	type OperationKind,
	type Sql,
	type StartRole,
} from "@workbench/sdk";
import type { SQL } from "bun";
import * as Y from "yjs";
import { z } from "zod";
import { type CollabReading, recordEventFor } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import { findMembership } from "./memberships.ts";
import { objectKey } from "./object-register.ts";
import { CORE_OWNER_NAME } from "./owner.ts";
import { quote } from "./quote.ts";
import type { AddressedObject } from "./realtime-frames.ts";
import { customRoleGrants, isStartRole } from "./roles.ts";
import { statementsIn } from "./transaction-statements.ts";

/** The most bytes the merged state of one collab document may have. */
const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

/** An edit that would store more updates for a document merges them into one. */
const MAX_STORED_UPDATES = 50;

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

export class UnknownCollabRightError extends Error {
	constructor(plugin: string, right: string) {
		super(
			`plugin ${quote(plugin)} bound a collab document with the right ${quote(right)}, which no operation of the plugin requires`,
		);
		this.name = "UnknownCollabRightError";
	}
}

export type CollabCall = {
	readonly transaction: Sql;
	readonly plugin: string;
	readonly workspace: string;
	readonly operation: string;
	readonly kind: OperationKind;
	/** The rights a role can be granted; a collab document names only these. */
	readonly grantableRights: ReadonlySet<string>;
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

function requireRightOf(call: CollabCall, right: string): void {
	if (!right.startsWith(`${call.plugin}.`) || !call.grantableRights.has(right))
		throw new UnknownCollabRightError(call.plugin, right);
}

export function collabOf(call: CollabCall): Collab {
	return {
		bind: async (object, { read, edit }: CollabRights) => {
			if (!CAN_BIND[call.kind])
				throw new CollabBoundByQueryError(call.operation);
			const { type, id } = validKey(call.plugin, object);
			requireRightOf(call, read);
			requireRightOf(call, edit);
			const registered = await call.transaction`
				SELECT 1 FROM core.objects
				WHERE plugin = ${call.plugin} AND type = ${type} AND id = ${id}
					AND workspace_id = ${call.workspace}
				FOR SHARE`;
			if (registered.length === 0)
				throw new UnregisteredCollabObjectError(call.plugin, { type, id });
			await call.transaction`
				INSERT INTO core.collab_documents (plugin, type, id, workspace_id, read_right, edit_right, bound_at)
				VALUES (${call.plugin}, ${type}, ${id}, ${call.workspace}, ${read}, ${edit}, ${call.now()})
				ON CONFLICT (plugin, type, id)
				DO UPDATE SET read_right = excluded.read_right, edit_right = excluded.edit_right`;
		},
	};
}

const storedUpdate = z.object({ content: z.instanceof(Uint8Array) });

const documentRow = z.object({
	document_id: z.string(),
	read_right: z.string(),
	edit_right: z.string(),
});

/** The key of a bound document in `core.collab_documents`, as Postgres returns a bigint. */
type DocumentId = string;

type BoundDocument = {
	readonly id: DocumentId;
	readonly rights: CollabRights;
};

async function findDocument(
	sql: Sql,
	{ workspace, object }: AddressedObject,
): Promise<BoundDocument | null> {
	const [row] = z.array(documentRow).parse(
		await sql`
			SELECT document_id::text, read_right, edit_right FROM core.collab_documents
			WHERE plugin = ${object.plugin} AND type = ${object.type} AND id = ${object.id}
				AND workspace_id = ${workspace}`,
	);
	return row === undefined
		? null
		: {
				id: row.document_id,
				rights: { read: row.read_right, edit: row.edit_right },
			};
}

const lockedRow = documentRow.extend({
	stored_bytes: z.number(),
	stored_updates: z.number(),
});

type LockedDocument = BoundDocument & {
	readonly storedBytes: number;
	readonly storedUpdates: number;
};

/** Locks the row of a bound document until the transaction ends, so that its updates do not change meanwhile. */
async function lockDocument(
	transaction: SQL,
	{ workspace, object }: AddressedObject,
): Promise<LockedDocument | null> {
	const [row] = z.array(lockedRow).parse(
		await transaction`
			SELECT document_id::text, read_right, edit_right, stored_bytes, stored_updates
			FROM core.collab_documents
			WHERE plugin = ${object.plugin} AND type = ${object.type} AND id = ${object.id}
				AND workspace_id = ${workspace}
			FOR UPDATE`,
	);
	return row === undefined
		? null
		: {
				id: row.document_id,
				rights: { read: row.read_right, edit: row.edit_right },
				storedBytes: row.stored_bytes,
				storedUpdates: row.stored_updates,
			};
}

/**
 * The state of all updates as one update. Applying them to a document,
 * rather than `Y.mergeUpdates`, drops the content of deleted text, so the
 * state shrinks when an edit removes what earlier ones added.
 */
function mergedStateOf(updates: readonly Uint8Array[]): Uint8Array {
	const doc = new Y.Doc();
	doc.transact(() => {
		for (const update of updates) Y.applyUpdate(doc, update);
	});
	return Y.encodeStateAsUpdate(doc);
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

export function collabReaderOf({
	sql,
	plugin,
	workspace,
}: CollabReading): CollabReader {
	return {
		findDocument: async (object) => {
			const { type, id } = validKey(plugin, object);
			const document = await findDocument(sql, {
				workspace,
				object: { plugin, type, id },
			});
			if (document === null) return null;
			const doc = new Y.Doc();
			Y.applyUpdate(
				doc,
				Y.mergeUpdates(await storedUpdatesOf(sql, document.id)),
			);
			return doc;
		},
	};
}

export type OpenedCollabDocument = {
	readonly kind: "opened";
	/** What a client with the given state vector misses, as one Yjs update. */
	readonly update: Uint8Array;
	/** The state vector of the stored document. */
	readonly stateVector: Uint8Array;
	/** Whether the role of the actor grants the edit right of the document. */
	readonly isEditable: boolean;
};

export type CollabOpening =
	| OpenedCollabDocument
	| { readonly kind: "document_not_found" }
	| { readonly kind: "missing_right" };

export type CollabEdit =
	| "stored"
	| "document_not_found"
	| "document_full"
	| "missing_right";

export type CollabStore = {
	/** Opens a bound document for an actor whose role grants its read right. */
	open(
		document: AddressedObject,
		actor: Actor,
		stateVector: Uint8Array,
	): Promise<CollabOpening>;
	/** Stores an update of an actor whose role grants the edit right of the document. */
	edit(
		document: AddressedObject,
		actor: Actor,
		update: Uint8Array,
	): Promise<CollabEdit>;
};

/** The start roles a right is granted to, as the plugin declared it. */
export type StartRolesGranting = (right: string) => ReadonlySet<StartRole>;

export type CollabStoreOptions = {
	readonly sql: SQL;
	readonly events: EventRegistry;
	readonly startRolesGranting: StartRolesGranting;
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

export function createCollabStore(options: CollabStoreOptions): CollabStore {
	const { sql } = options;

	/** Whether the actor's role in the workspace grants the right, as for an operation. */
	const roleGrants = async (
		transaction: SQL,
		{ actor, workspace }: { readonly actor: Actor; readonly workspace: string },
		right: string,
	): Promise<boolean> => {
		const membership = await findMembership(
			transaction,
			workspace,
			actor,
			"none",
		);
		if (membership.kind !== "member") return false;
		if (isStartRole(membership.role))
			return options.startRolesGranting(right).has(membership.role);
		return customRoleGrants(transaction, membership.role, right);
	};

	const append = async (
		transaction: SQL,
		document: LockedDocument,
		update: Uint8Array,
	): Promise<void> => {
		await transaction`
			INSERT INTO core.collab_updates (document_id, content, stored_at)
			VALUES (${document.id}::bigint, ${update}, ${options.now()})`;
		await transaction`
			UPDATE core.collab_documents
			SET stored_bytes = stored_bytes + ${update.byteLength},
				stored_updates = stored_updates + 1
			WHERE document_id = ${document.id}::bigint`;
	};

	const replaceByMerged = async (
		transaction: SQL,
		document: LockedDocument,
		merged: Uint8Array,
	): Promise<void> => {
		await transaction`
			DELETE FROM core.collab_updates WHERE document_id = ${document.id}::bigint`;
		await transaction`
			INSERT INTO core.collab_updates (document_id, content, stored_at)
			VALUES (${document.id}::bigint, ${merged}, ${options.now()})`;
		await transaction`
			UPDATE core.collab_documents
			SET stored_bytes = ${merged.byteLength}, stored_updates = 1
			WHERE document_id = ${document.id}::bigint`;
	};

	/** Stores the update, merging all updates into one once there would be too many or too large ones. */
	const store = async (
		transaction: SQL,
		document: LockedDocument,
		update: Uint8Array,
	): Promise<"stored" | "document_full"> => {
		if (
			document.storedUpdates < MAX_STORED_UPDATES &&
			document.storedBytes + update.byteLength <= MAX_DOCUMENT_BYTES
		) {
			await append(transaction, document, update);
			return "stored";
		}
		const merged = mergedStateOf([
			...(await storedUpdatesOf(statementsIn(transaction), document.id)),
			update,
		]);
		if (merged.byteLength > MAX_DOCUMENT_BYTES) return "document_full";
		await replaceByMerged(transaction, document, merged);
		return "stored";
	};

	return {
		open: (addressed, actor, stateVector) =>
			sql.begin("read only", async (transaction): Promise<CollabOpening> => {
				const document = await findDocument(
					statementsIn(transaction),
					addressed,
				);
				if (document === null) return { kind: "document_not_found" };
				const reader = { actor, workspace: addressed.workspace };
				if (!(await roleGrants(transaction, reader, document.rights.read)))
					return { kind: "missing_right" };
				const merged = Y.mergeUpdates(
					await storedUpdatesOf(statementsIn(transaction), document.id),
				);
				return {
					kind: "opened",
					update: Y.diffUpdate(merged, stateVector),
					stateVector: Y.encodeStateVectorFromUpdate(merged),
					isEditable: await roleGrants(
						transaction,
						reader,
						document.rights.edit,
					),
				};
			}),
		edit: async (addressed, actor, update) => {
			const { workspace, object } = addressed;
			const outcome = await sql.begin(
				async (transaction): Promise<CollabEdit> => {
					const document = await lockDocument(transaction, addressed);
					if (document === null) return "document_not_found";
					if (
						!(await roleGrants(
							transaction,
							{ actor, workspace },
							document.rights.edit,
						))
					)
						return "missing_right";
					const stored = await store(transaction, document, update);
					if (stored === "document_full") return stored;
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
					return stored;
				},
			);
			if (outcome === "stored") options.eventsCommitted();
			return outcome;
		},
	};
}
