import { isShortcut, type Shortcut, shortcut } from "@workbench/sdk";
import { LOCALES, REGION_PLACES, REGIONS } from "@workbench/sdk/client";
import { z } from "zod";
import { CAMEL_CASE } from "../command-name.ts";
import { PLUGIN_FILES_PATH_PREFIX } from "./shell-release.ts";

const commandBase = {
	id: z.string().regex(CAMEL_CASE),
	title: z.string(),
	shortcut: z
		.string()
		.refine(isShortcut)
		.transform((value): Shortcut => shortcut(value))
		.optional(),
};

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

export type ValidClientCatalog = z.infer<typeof clientCatalogSchema>;

export const pluginClientSchema = z.object({
	catalog: clientCatalogSchema,
	chunk: z.string().startsWith(PLUGIN_FILES_PATH_PREFIX),
	stylesheet: z.string().startsWith(PLUGIN_FILES_PATH_PREFIX),
});

export type PluginClient = z.infer<typeof pluginClientSchema>;

export type ClientCatalogCheck =
	| { readonly catalog: ValidClientCatalog; readonly problem?: undefined }
	| { readonly catalog?: undefined; readonly problem: string };

/**
 * The catalog of a client part as the shell uses it, keeping only the texts
 * its views, commands and settings name, or the problem that makes it invalid.
 */
export function checkClientCatalog(catalog: unknown): ClientCatalogCheck {
	const parsed = clientCatalogSchema.safeParse(catalog);
	return parsed.success
		? { catalog: withNamedTextsOnly(parsed.data) }
		: { problem: z.prettifyError(parsed.error) };
}

function withNamedTextsOnly(catalog: ValidClientCatalog): ValidClientCatalog {
	const named = new Set([
		...catalog.views.map(({ title }) => title),
		...catalog.commands.map(({ title }) => title),
		...catalog.settings.flatMap(({ label, choices }) => [
			...(label === undefined ? [] : [label]),
			...choices.map((choice) => choice.label),
		]),
	]);
	const namedOnly = (texts: Readonly<Record<string, string>>) =>
		Object.fromEntries(Object.entries(texts).filter(([key]) => named.has(key)));
	const messages = clientCatalogSchema.shape.messages.parse(
		Object.fromEntries(
			LOCALES.map((locale) => [locale, namedOnly(catalog.messages[locale])]),
		),
	);
	return { ...catalog, messages };
}
