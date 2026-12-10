import {
	defineOperation,
	defineOperationErrors,
	defineRight,
	type OperationContext,
} from "@workbench/sdk";
import { z } from "zod";
import { isPluginId } from "./plugin-id.ts";

const MAX_REGIONS_BYTES = 256 * 1024;

const MAX_REGION_NAME_LENGTH = 50;

export const layoutArrange = defineRight({
	name: "core.layout.arrange",
	defaultRoles: ["owner", "editor", "viewer"],
});

function jsonBytes(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export const layoutSchema = z.object({
	layoutPlugin: z
		.string()
		.refine((plugin): boolean => isPluginId(plugin), "Not a plugin ID"),
	regions: z
		.record(z.string().min(1).max(MAX_REGION_NAME_LENGTH), z.json())
		.refine(
			(regions) => jsonBytes(regions) <= MAX_REGIONS_BYTES,
			`Larger than ${MAX_REGIONS_BYTES} bytes`,
		),
});

const storedLayout = z.object({
	layout_plugin: z.string(),
	regions: z.record(z.string(), z.json()),
});

export const foundLayout = z.object({ layout: layoutSchema.nullable() });

export const findLayoutOperation = defineOperation({
	name: "findLayout",
	kind: "query",
	target: "workspace",
	right: layoutArrange.name,
	input: z.object({}),
	output: foundLayout,
	errors: defineOperationErrors({}),
	execute: async (_input, ctx) => {
		const [row] = z
			.array(storedLayout)
			.max(1)
			.parse(
				await ctx.sql`
				SELECT layout_plugin, regions FROM core.layouts
				WHERE workspace_id = ${ctx.workspace}
					AND actor_kind = ${ctx.actor.kind} AND actor_id = ${ctx.actor.id}`,
			);
		return {
			layout:
				row === undefined
					? null
					: { layoutPlugin: row.layout_plugin, regions: row.regions },
		};
	},
});

export const saveLayoutOperation = defineOperation({
	name: "saveLayout",
	kind: "mutation",
	target: "workspace",
	right: layoutArrange.name,
	input: layoutSchema,
	output: z.object({ savedAt: z.iso.datetime() }),
	errors: defineOperationErrors({}),
	execute: async (layout, ctx) => {
		const savedAt = await saveActorLayout(ctx, layout);
		return { savedAt: savedAt.toISOString() };
	},
});

/** Saves the layout of the calling actor in the workspace of the call. */
export async function saveActorLayout(
	ctx: OperationContext,
	{ layoutPlugin, regions }: z.infer<typeof layoutSchema>,
): Promise<Date> {
	const savedAt = ctx.now();
	await ctx.sql`
		INSERT INTO core.layouts (workspace_id, actor_kind, actor_id, layout_plugin, regions, saved_at)
		VALUES (${ctx.workspace}, ${ctx.actor.kind}, ${ctx.actor.id}, ${layoutPlugin}, ${JSON.stringify(regions)}::text::jsonb, ${savedAt})
		ON CONFLICT (workspace_id, actor_kind, actor_id)
		DO UPDATE SET layout_plugin = EXCLUDED.layout_plugin, regions = EXCLUDED.regions, saved_at = EXCLUDED.saved_at`;
	return savedAt;
}
