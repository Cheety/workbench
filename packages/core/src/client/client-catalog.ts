import { isShortcut, type Shortcut, shortcut } from "@workbench/sdk";
import { LOCALES, REGION_PLACES, REGIONS } from "@workbench/sdk/client";
import { z } from "zod";
import { CAMEL_CASE } from "../command-name.ts";

const commandBase = {
	id: z.string().regex(CAMEL_CASE),
	title: z.string(),
	shortcut: z
		.string()
		.refine(isShortcut)
		.transform((value): Shortcut => shortcut(value))
		.optional(),
};

/**
 * The catalog of a client part as data, as the build reads it from the module
 * in `workbench.plugin.catalog` and the instance serves it: the texts per
 * locale, views, commands, region contributions, setting labels and whether
 * the code provides a layout. It names code only by ID.
 */
export const clientCatalogSchema = z.object({
	messages: z.record(z.enum(LOCALES), z.record(z.string(), z.string())),
	views: z
		.array(
			z.object({
				id: z.string(),
				title: z.string(),
				regions: z.tuple([z.enum(REGIONS)], z.enum(REGIONS)),
			}),
		)
		.default([]),
	commands: z
		.array(
			z.discriminatedUnion("kind", [
				z.object({
					...commandBase,
					kind: z.literal("operation"),
					operation: z.string().regex(CAMEL_CASE),
				}),
				z.object({ ...commandBase, kind: z.literal("client") }),
			]),
		)
		.default([]),
	contributions: z
		.array(
			z.object({
				id: z.string().regex(CAMEL_CASE),
				region: z.enum(REGIONS),
				place: z.enum(REGION_PLACES),
				order: z.number().int().default(0),
			}),
		)
		.refine(
			(contributions) =>
				new Set(contributions.map(({ id }) => id)).size ===
				contributions.length,
		)
		.default([]),
	settings: z
		.array(
			z.object({
				key: z.string(),
				label: z.string().optional(),
				choices: z
					.array(
						z.object({
							value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
							label: z.string(),
						}),
					)
					.default([]),
			}),
		)
		.default([]),
	layout: z.boolean().default(false),
});

export type ClientCatalogData = z.infer<typeof clientCatalogSchema>;

/**
 * The client part of an active plugin as `GET /api/plugins` lists it: its
 * catalog and the path of the chunk with its code, under `/assets/`.
 */
export const pluginClientSchema = z.object({
	catalog: clientCatalogSchema,
	chunk: z.string().startsWith("/assets/"),
});

export type PluginClient = z.infer<typeof pluginClientSchema>;
