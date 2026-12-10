import {
	defineOperation,
	defineOperationErrors,
	defineRight,
	type OperationContext,
} from "@workbench/sdk";
import { z } from "zod";
import {
	invalidCursorErrors,
	newestFirstKeyset,
	newestFirstPageRequest,
	PAST_THE_NEWEST,
	pageOf,
} from "./keyset-pages.ts";
import { layoutArrange, layoutSchema, saveActorLayout } from "./layouts.ts";
import { workspaceIdSchema } from "./workspace-id.ts";

const MAX_WORKSPACE_LAYOUT_NAME_LENGTH = 100;

export const layoutPublish = defineRight({
	name: "core.layout.publish",
	defaultRoles: ["owner", "editor"],
});

export const describedWorkspaceLayout = z.object({
	id: z.string(),
	name: z.string(),
	layoutPlugin: z.string(),
	publishedAt: z.iso.datetime(),
});

const describedWorkspaceLayoutRow = z.object({
	id: z.string(),
	name: z.string(),
	layout_plugin: z.string(),
	published_at: z.date(),
});

function describeWorkspaceLayout(
	row: z.infer<typeof describedWorkspaceLayoutRow>,
): z.infer<typeof describedWorkspaceLayout> {
	return {
		id: row.id,
		name: row.name,
		layoutPlugin: row.layout_plugin,
		publishedAt: row.published_at.toISOString(),
	};
}

export const publishLayoutOperation = defineOperation({
	name: "publishLayout",
	kind: "mutation",
	target: "workspace",
	right: layoutPublish.name,
	input: layoutSchema.extend({
		name: z.string().trim().min(1).max(MAX_WORKSPACE_LAYOUT_NAME_LENGTH),
	}),
	output: describedWorkspaceLayout,
	errors: defineOperationErrors({}),
	execute: async ({ name, layoutPlugin, regions }, ctx) => {
		const id = ctx.newId();
		const publishedAt = ctx.now();
		await ctx.sql`
			INSERT INTO core.workspace_layouts (id, workspace_id, name, layout_plugin, regions, published_at)
			VALUES (${id}, ${ctx.workspace}, ${name}, ${layoutPlugin}, ${JSON.stringify(regions)}::text::jsonb, ${publishedAt})`;
		return {
			id,
			name,
			layoutPlugin,
			publishedAt: publishedAt.toISOString(),
		};
	},
});

const listedWorkspaceLayouts = newestFirstKeyset(
	"the list of workspace layouts",
	describedWorkspaceLayoutRow,
	(row) => row.published_at,
);

export const workspaceLayoutPage = z.object({
	workspaceLayouts: z.array(describedWorkspaceLayout),
	nextCursor: z.string().nullable(),
});

export const listWorkspaceLayoutsOperation = defineOperation({
	name: "listWorkspaceLayouts",
	kind: "query",
	target: "workspace",
	right: layoutArrange.name,
	input: newestFirstPageRequest,
	output: workspaceLayoutPage,
	errors: invalidCursorErrors,
	execute: async (request, ctx) => {
		const page = await pageOf(
			listedWorkspaceLayouts,
			request,
			(after, upTo) => {
				const { at, id } = after ?? PAST_THE_NEWEST;
				return ctx.sql`
				SELECT id, name, layout_plugin, published_at
				FROM core.workspace_layouts
				WHERE workspace_id = ${ctx.workspace} AND (published_at, id) < (${at}, ${id})
				ORDER BY published_at DESC, id DESC
				LIMIT ${upTo}`;
			},
		);
		return {
			workspaceLayouts: page.rows.map(describeWorkspaceLayout),
			nextCursor: page.nextCursor,
		};
	},
});

const workspaceLayoutRow = describedWorkspaceLayoutRow.extend({
	workspace_id: workspaceIdSchema,
	regions: z.record(z.string(), z.json()),
});

const namedWorkspaceLayout = z.object({ workspaceLayout: z.guid() });

/**
 * The workspace layout the input names. One of another workspace fails
 * exactly like one that does not exist, so an actor learns nothing about it.
 */
async function requireWorkspaceLayout(
	ctx: OperationContext,
	id: string,
): Promise<z.infer<typeof workspaceLayoutRow>> {
	const [found] = z
		.array(workspaceLayoutRow)
		.max(1)
		.parse(
			await ctx.sql`
				SELECT id, workspace_id, name, layout_plugin, regions, published_at
				FROM core.workspace_layouts
				WHERE id = ${id}`,
		);
	return ctx.auth.requireAccess(
		found === undefined
			? undefined
			: { ...found, workspace: found.workspace_id, holder: null },
	);
}

export const openedWorkspaceLayout = describedWorkspaceLayout.extend(
	layoutSchema.shape,
);

export const getWorkspaceLayoutOperation = defineOperation({
	name: "getWorkspaceLayout",
	kind: "query",
	target: "object",
	right: layoutArrange.name,
	input: namedWorkspaceLayout,
	output: openedWorkspaceLayout,
	errors: defineOperationErrors({}),
	execute: async ({ workspaceLayout }, ctx) => {
		const found = await requireWorkspaceLayout(ctx, workspaceLayout);
		return { ...describeWorkspaceLayout(found), regions: found.regions };
	},
});

export const adoptWorkspaceLayoutOperation = defineOperation({
	name: "adoptWorkspaceLayout",
	kind: "mutation",
	target: "object",
	right: layoutArrange.name,
	input: namedWorkspaceLayout,
	output: z.object({ layout: layoutSchema, savedAt: z.iso.datetime() }),
	errors: defineOperationErrors({}),
	execute: async ({ workspaceLayout }, ctx) => {
		const found = await requireWorkspaceLayout(ctx, workspaceLayout);
		const layout = {
			layoutPlugin: found.layout_plugin,
			regions: found.regions,
		};
		const savedAt = await saveActorLayout(ctx, layout);
		return { layout, savedAt: savedAt.toISOString() };
	},
});
