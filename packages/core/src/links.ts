import {
	type AccessedObject,
	defineOperation,
	defineRight,
	type OperationContext,
	OperationError,
	type Sql,
} from "@workbench/sdk";
import { SQL } from "bun";
import { z } from "zod";
import { type Keyset, pageOf, pageRequestFields } from "./keyset-pages.ts";
import { MAX_LINK_TYPE_LENGTH } from "./link-types.ts";
import {
	MAX_ID_LENGTH,
	MAX_TYPE_LENGTH,
	objectKey,
} from "./object-register.ts";
import { MAX_PLUGIN_ID_LENGTH } from "./plugin-id.ts";
import { quote } from "./quote.ts";

const MAX_JSON_BYTES_PER_UNIT = 6;

const CURSOR_FRAME_BYTES = 13;

const MAX_CURSOR_BYTES =
	(MAX_LINK_TYPE_LENGTH +
		MAX_PLUGIN_ID_LENGTH +
		MAX_TYPE_LENGTH +
		MAX_ID_LENGTH) *
		MAX_JSON_BYTES_PER_UNIT +
	CURSOR_FRAME_BYTES;

const MAX_CURSOR_LENGTH = Math.ceil((MAX_CURSOR_BYTES * 4) / 3);

export const linkEdit = defineRight({
	name: "core.link.edit",
	defaultRoles: ["owner", "editor"],
});

export const linkRead = defineRight({
	name: "core.link.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

const objectRef = objectKey.extend({
	plugin: z.string().min(1).max(MAX_PLUGIN_ID_LENGTH),
});

export type ObjectRef = z.infer<typeof objectRef>;

const linkType = z.string().min(1).max(MAX_LINK_TYPE_LENGTH);

const linkedObjectRow = z.object({
	link_type: z.string(),
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
	title: z.string(),
});

type LinkedObjectRow = z.infer<typeof linkedObjectRow>;

/** The position of a linked object: link type, then plugin, type and id. */
export type LinkPosition = {
	readonly linkType: string;
	readonly plugin: string;
	readonly type: string;
	readonly id: string;
};

const linkedObjects = (
	list: string,
): Keyset<LinkedObjectRow, LinkPosition> => ({
	list,
	row: linkedObjectRow,
	position: z
		.tuple([z.string(), z.string(), z.string(), z.string()])
		.transform(([linkType, plugin, type, id]) => ({
			linkType,
			plugin,
			type,
			id,
		})),
	positionOf: (row) => ({
		linkType: row.link_type,
		plugin: row.plugin,
		type: row.type,
		id: row.id,
	}),
	encode: ({ linkType, plugin, type, id }) => [linkType, plugin, type, id],
});

const linkOutput = z.object({
	type: z.string(),
	object: objectRef.extend({ title: z.string() }),
});

const linkPage = z.object({
	links: z.array(linkOutput),
	nextCursor: z.string().nullable(),
});

function linkOf(row: LinkedObjectRow): z.infer<typeof linkOutput> {
	return {
		type: row.link_type,
		object: {
			plugin: row.plugin,
			type: row.type,
			id: row.id,
			title: row.title,
		},
	};
}

const FOREIGN_KEY_VIOLATION = "23503";

function isForeignKeyViolation(error: unknown): boolean {
	return (
		error instanceof SQL.PostgresError && error.errno === FOREIGN_KEY_VIOLATION
	);
}

const registeredObjectRow = z.object({ workspace_id: z.string() });

async function requireRegistered(
	ctx: OperationContext,
	{ plugin, type, id }: ObjectRef,
): Promise<void> {
	const [found] = await ctx.sql`
		SELECT workspace_id FROM core.objects
		WHERE plugin = ${plugin} AND type = ${type} AND id = ${id}`;
	ctx.auth.requireAccess<AccessedObject>(
		found === undefined
			? undefined
			: {
					workspace: registeredObjectRow.parse(found).workspace_id,
					holder: null,
				},
	);
}

/**
 * The objects the links of `from` point to, after `after` in the order of
 * link type, plugin, type and id, with their titles.
 */
export function linksAfter(
	sql: Sql,
	from: ObjectRef,
	after: LinkPosition | null,
	upTo: number,
): Promise<readonly unknown[]> {
	return after === null
		? sql`
			SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
			FROM core.links
			JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.to_plugin, links.to_type, links.to_id)
			WHERE (links.from_plugin, links.from_type, links.from_id) = (${from.plugin}, ${from.type}, ${from.id})
			ORDER BY links.link_type, links.to_plugin, links.to_type, links.to_id
			LIMIT ${upTo}`
		: sql`
			SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
			FROM core.links
			JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.to_plugin, links.to_type, links.to_id)
			WHERE (links.from_plugin, links.from_type, links.from_id) = (${from.plugin}, ${from.type}, ${from.id})
				AND (links.link_type, links.to_plugin, links.to_type, links.to_id)
					> (${after.linkType}, ${after.plugin}, ${after.type}, ${after.id})
			ORDER BY links.link_type, links.to_plugin, links.to_type, links.to_id
			LIMIT ${upTo}`;
}

export type Backlinks = {
	readonly to: ObjectRef;
	readonly linkType: string | null;
};

/**
 * The objects whose links point to `to`, only of `linkType` unless it is
 * null, after `after` in the order of link type, plugin, type and id, with
 * their titles.
 */
export function backlinksAfter(
	sql: Sql,
	{ to, linkType }: Backlinks,
	after: LinkPosition | null,
	upTo: number,
): Promise<readonly unknown[]> {
	if (linkType === null)
		return after === null
			? sql`
				SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
				FROM core.links
				JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.from_plugin, links.from_type, links.from_id)
				WHERE (links.to_plugin, links.to_type, links.to_id) = (${to.plugin}, ${to.type}, ${to.id})
				ORDER BY links.link_type, links.from_plugin, links.from_type, links.from_id
				LIMIT ${upTo}`
			: sql`
				SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
				FROM core.links
				JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.from_plugin, links.from_type, links.from_id)
				WHERE (links.to_plugin, links.to_type, links.to_id) = (${to.plugin}, ${to.type}, ${to.id})
					AND (links.link_type, links.from_plugin, links.from_type, links.from_id)
						> (${after.linkType}, ${after.plugin}, ${after.type}, ${after.id})
				ORDER BY links.link_type, links.from_plugin, links.from_type, links.from_id
				LIMIT ${upTo}`;
	return after === null
		? sql`
			SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
			FROM core.links
			JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.from_plugin, links.from_type, links.from_id)
			WHERE (links.to_plugin, links.to_type, links.to_id, links.link_type) = (${to.plugin}, ${to.type}, ${to.id}, ${linkType})
			ORDER BY links.link_type, links.from_plugin, links.from_type, links.from_id
			LIMIT ${upTo}`
		: sql`
			SELECT links.link_type, objects.plugin, objects.type, objects.id, objects.title
			FROM core.links
			JOIN core.objects ON (objects.plugin, objects.type, objects.id) = (links.from_plugin, links.from_type, links.from_id)
			WHERE (links.to_plugin, links.to_type, links.to_id, links.link_type) = (${to.plugin}, ${to.type}, ${to.id}, ${linkType})
				AND (links.link_type, links.from_plugin, links.from_type, links.from_id)
					> (${after.linkType}, ${after.plugin}, ${after.type}, ${after.id})
			ORDER BY links.link_type, links.from_plugin, links.from_type, links.from_id
			LIMIT ${upTo}`;
}

/**
 * The operations on the links between objects, `linkObjects` accepting only
 * the link types the active plugins declare.
 */
export function linkOperationsOf(declaredLinkTypes: ReadonlySet<string>) {
	const linkObjects = defineOperation({
		name: "linkObjects",
		kind: "mutation",
		target: "object",
		right: linkEdit.name,
		input: z.object({ from: objectRef, to: objectRef, type: linkType }),
		output: z.object({ from: objectRef, to: objectRef, type: z.string() }),
		execute: async ({ from, to, type }, ctx) => {
			await requireRegistered(ctx, from);
			await requireRegistered(ctx, to);
			if (!declaredLinkTypes.has(type))
				throw new OperationError(
					"rejected",
					"undeclared_link_type",
					`no active plugin declares the link type ${quote(type)}`,
				);
			try {
				await ctx.sql`
					INSERT INTO core.links
						(workspace_id, from_plugin, from_type, from_id, link_type, to_plugin, to_type, to_id)
					VALUES (${ctx.workspace}, ${from.plugin}, ${from.type}, ${from.id}, ${type}, ${to.plugin}, ${to.type}, ${to.id})
					ON CONFLICT DO NOTHING`;
			} catch (error) {
				// A concurrent mutation unregistered an object after the checks above.
				if (isForeignKeyViolation(error)) ctx.auth.requireAccess(undefined);
				throw error;
			}
			return { from, to, type };
		},
	});
	const listLinks = defineOperation({
		name: "listLinks",
		kind: "query",
		target: "object",
		right: linkRead.name,
		input: z.object({
			object: objectRef,
			...pageRequestFields(MAX_CURSOR_LENGTH),
		}),
		output: linkPage,
		execute: async ({ object, limit, cursor }, ctx) => {
			await requireRegistered(ctx, object);
			const page = await pageOf(
				linkedObjects("the links of the object"),
				{ limit, cursor },
				(after, upTo) => linksAfter(ctx.sql, object, after, upTo),
			);
			return { links: page.rows.map(linkOf), nextCursor: page.nextCursor };
		},
	});
	const listBacklinks = defineOperation({
		name: "listBacklinks",
		kind: "query",
		target: "object",
		right: linkRead.name,
		input: z.object({
			object: objectRef,
			type: linkType.nullable(),
			...pageRequestFields(MAX_CURSOR_LENGTH),
		}),
		output: linkPage,
		execute: async ({ object, type, limit, cursor }, ctx) => {
			await requireRegistered(ctx, object);
			const page = await pageOf(
				linkedObjects("the backlinks of the object"),
				{ limit, cursor },
				(after, upTo) =>
					backlinksAfter(ctx.sql, { to: object, linkType: type }, after, upTo),
			);
			return { links: page.rows.map(linkOf), nextCursor: page.nextCursor };
		},
	});
	return { linkObjects, listLinks, listBacklinks };
}
