import {
	defineOperation,
	defineRight,
	type ObjectKey,
	type ObjectRegister,
	type ObjectRegistration,
	type OperationKind,
	type Sql,
} from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";
import { type Keyset, pageOf, pageRequestFields } from "./keyset-pages.ts";
import { quote } from "./quote.ts";
import { MAX_PLUGIN_NAME_LENGTH } from "./schema-name.ts";

const MAX_TITLE_LENGTH = 200;

const MAX_ID_LENGTH = 200;

const MAX_TYPE_LENGTH = 50;

const MAX_OBJECTS_AT_ONCE = 1000;

// JSON escapes a control character or a lone surrogate to six bytes, the most
// any UTF-16 unit of a string takes.
const MAX_JSON_BYTES_PER_UNIT = 6;

// `["`, three `","` and `"]` frame the title, id, plugin and type of a cursor.
const CURSOR_FRAME_BYTES = 13;

const MAX_CURSOR_BYTES =
	(MAX_TITLE_LENGTH +
		MAX_ID_LENGTH +
		MAX_PLUGIN_NAME_LENGTH +
		MAX_TYPE_LENGTH) *
		MAX_JSON_BYTES_PER_UNIT +
	CURSOR_FRAME_BYTES;

// base64url turns every three bytes into four characters, without padding.
const MAX_CURSOR_LENGTH = Math.ceil((MAX_CURSOR_BYTES * 4) / 3);

const objectKey = z.object({
	type: z
		.string()
		.max(MAX_TYPE_LENGTH)
		.regex(/^[a-z][a-zA-Z0-9]*$/),
	id: z.string().min(1).max(MAX_ID_LENGTH),
});

const objectRegistration = objectKey.extend({
	title: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
});

export class InvalidObjectRegistrationError extends Error {
	constructor(problem: string) {
		super(`the plugin cannot register these objects: ${problem}`);
		this.name = "InvalidObjectRegistrationError";
	}
}

export class ObjectRegisteredInAnotherWorkspaceError extends Error {
	constructor(plugin: string) {
		super(
			`plugin ${quote(plugin)} registered an object that it registered in another workspace`,
		);
		this.name = "ObjectRegisteredInAnotherWorkspaceError";
	}
}

export class ObjectRegisterChangedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} changed the object register; only a mutation registers and unregisters objects`,
		);
		this.name = "ObjectRegisterChangedByQueryError";
	}
}

/** Where an operation reaches the object register: its plugin, workspace and transaction. */
export type ObjectRegisterCall = {
	readonly transaction: SQL;
	readonly plugin: string;
	readonly workspace: string;
	readonly operation: string;
	readonly kind: OperationKind;
};

const CAN_CHANGE: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

/** The object register of `ctx.objects` for one call of an operation. */
export function objectRegisterOf(call: ObjectRegisterCall): ObjectRegister {
	const requireChange = (): void => {
		if (!CAN_CHANGE[call.kind])
			throw new ObjectRegisterChangedByQueryError(call.operation);
	};
	return {
		register: async (objects) => {
			requireChange();
			await register(call, validObjects(objectRegistration, objects));
		},
		unregister: async (objects) => {
			requireChange();
			await unregister(call, validObjects(objectKey, objects));
		},
	};
}

function validObjects<Valid extends ObjectKey>(
	schema: z.ZodType<Valid>,
	objects: readonly unknown[],
): readonly Valid[] {
	if (objects.length > MAX_OBJECTS_AT_ONCE)
		throw new InvalidObjectRegistrationError(
			`${objects.length} objects are more than ${MAX_OBJECTS_AT_ONCE} at once`,
		);
	const parsed = z.array(schema).safeParse(objects);
	if (!parsed.success)
		throw new InvalidObjectRegistrationError(
			parsed.error.issues
				.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
				.join("; "),
		);
	const keys = new Set(parsed.data.map(({ type, id }) => `${type}\n${id}`));
	if (keys.size < parsed.data.length)
		throw new InvalidObjectRegistrationError("an object is named twice");
	return parsed.data;
}

async function register(
	{ transaction, plugin, workspace }: ObjectRegisterCall,
	objects: readonly ObjectRegistration[],
): Promise<void> {
	if (objects.length === 0) return;
	const written: unknown[] = await transaction`
		INSERT INTO core.objects (plugin, type, id, workspace_id, title)
		SELECT ${plugin}, registered.type, registered.id, ${workspace}, registered.title
		FROM unnest(
			${column(transaction, objects, "type")}::text[],
			${column(transaction, objects, "id")}::text[],
			${column(transaction, objects, "title")}::text[]
		) AS registered (type, id, title)
		ON CONFLICT (plugin, type, id) DO UPDATE SET title = excluded.title
		WHERE objects.workspace_id = excluded.workspace_id
		RETURNING 1`;
	if (written.length < objects.length)
		throw new ObjectRegisteredInAnotherWorkspaceError(plugin);
}

async function unregister(
	{ transaction, plugin, workspace }: ObjectRegisterCall,
	objects: readonly ObjectKey[],
): Promise<void> {
	if (objects.length === 0) return;
	await transaction`
		DELETE FROM core.objects
		WHERE plugin = ${plugin} AND workspace_id = ${workspace}
			AND (type, id) IN (
				SELECT * FROM unnest(
					${column(transaction, objects, "type")}::text[],
					${column(transaction, objects, "id")}::text[]
				)
			)`;
}

function column<Row extends ObjectKey>(
	transaction: SQL,
	objects: readonly Row[],
	field: keyof Row & string,
) {
	return transaction.array(
		objects.map((object) => object[field]),
		"TEXT",
	);
}

export const objectSearch = defineRight({
	name: "core.object.search",
	defaultRoles: ["owner", "editor", "viewer"],
});

const foundObject = z.object({
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
	title: z.string(),
});

type FoundObject = z.infer<typeof foundObject>;

const foundObjects: Keyset<FoundObject, FoundObject> = {
	list: "the found objects",
	row: foundObject,
	position: z
		.tuple([z.string(), z.string(), z.string(), z.string()])
		.transform(([title, id, plugin, type]) => ({ title, id, plugin, type })),
	positionOf: (found) => found,
	encode: ({ title, id, plugin, type }) => [title, id, plugin, type],
};

/** A search of the register of one workspace for titles that start with `query`, in any case. */
export type ObjectSearch = {
	readonly workspace: string;
	readonly query: string;
};

/**
 * Reads the objects of the search after `after`, ordered by title with id,
 * plugin and type as the tie-breaker, through the index on the workspace and
 * the lowercase title; the pattern escapes `%`, `_` and `\` in the query.
 */
export function objectsAfter(
	sql: Sql,
	{ workspace, query }: ObjectSearch,
	after: FoundObject | null,
	upTo: number,
): Promise<readonly unknown[]> {
	const pattern = `${query.replaceAll(/[\\%_]/g, "\\$&")}%`;
	return after === null
		? sql`
			SELECT plugin, type, id, title FROM core.objects
			WHERE workspace_id = ${workspace} AND lower(title) LIKE lower(${pattern})
			ORDER BY title, id, plugin, type
			LIMIT ${upTo}`
		: sql`
			SELECT plugin, type, id, title FROM core.objects
			WHERE workspace_id = ${workspace} AND lower(title) LIKE lower(${pattern})
				AND (title, id, plugin, type) > (${after.title}, ${after.id}, ${after.plugin}, ${after.type})
			ORDER BY title, id, plugin, type
			LIMIT ${upTo}`;
}

export const searchObjectsOperation = defineOperation({
	name: "searchObjects",
	kind: "query",
	target: "workspace",
	right: objectSearch.name,
	input: z.object({
		query: z.string().trim().min(1).max(MAX_TITLE_LENGTH),
		...pageRequestFields(MAX_CURSOR_LENGTH),
	}),
	output: z.object({
		objects: z.array(foundObject),
		nextCursor: z.string().nullable(),
	}),
	execute: async ({ query, limit, cursor }, ctx) => {
		// A generic plan cannot narrow the index by the prefix of a parameter.
		await ctx.sql`SET LOCAL plan_cache_mode = force_custom_plan`;
		const page = await pageOf(foundObjects, { limit, cursor }, (after, upTo) =>
			objectsAfter(ctx.sql, { workspace: ctx.workspace, query }, after, upTo),
		);
		return { objects: page.rows, nextCursor: page.nextCursor };
	},
});
