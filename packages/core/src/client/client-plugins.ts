import {
	type LayoutProps,
	LOCALES,
	type Locale,
	REGIONS,
	type SettingChoice,
	type ShellView,
} from "@workbench/sdk/client";
import type { ComponentType } from "react";
import { z } from "zod";
import { isRecord } from "../is-record.ts";

export type ClientPluginLoaders = Readonly<
	Record<string, () => Promise<unknown>>
>;

export type LayoutPlugin = {
	readonly plugin: string;
	readonly component: ComponentType<LayoutProps>;
};

/** The translated texts of a setting, as its plugin labels it. */
export type SettingLabels = {
	readonly label: string | null;
	readonly choices: readonly {
		readonly value: SettingChoice;
		readonly label: string;
	}[];
};

/** The labels of the settings of the active plugins by their name, `<plugin>.<key>`. */
export type SettingLabelCatalog = ReadonlyMap<string, SettingLabels>;

export type ClientPlugins = {
	readonly layouts: readonly LayoutPlugin[];
	readonly views: readonly ShellView[];
	readonly settingLabels: SettingLabelCatalog;
};

export class InvalidClientPluginError extends Error {
	constructor(plugin: string) {
		super(`the client part of plugin "${plugin}" exports no client plugin`);
		this.name = "InvalidClientPluginError";
	}
}

export async function loadClientPlugins(
	loaders: ClientPluginLoaders,
	activePlugins: readonly string[],
	locale: Locale,
): Promise<ClientPlugins> {
	const loaded = await Promise.all(
		activePlugins.flatMap((plugin) => {
			const load = Object.hasOwn(loaders, plugin) ? loaders[plugin] : undefined;
			return load === undefined ? [] : [loadClientPlugin(plugin, load)];
		}),
	);
	return {
		layouts: loaded.flatMap(({ plugin, definition }) =>
			definition.layout === undefined
				? []
				: [{ plugin, component: definition.layout }],
		),
		views: loaded.flatMap(({ plugin, definition }) =>
			(definition.views ?? []).map((view) => ({
				id: `${plugin}.${view.id}`,
				title: definition.messages[locale][view.title] ?? view.title,
				component: view.component,
				regions: view.regions,
			})),
		),
		settingLabels: new Map(
			loaded.flatMap(({ plugin, definition }) => {
				const translated = translatorOf(definition.messages[locale]);
				return (definition.settings ?? []).map(
					(setting) =>
						[
							`${plugin}.${setting.key}`,
							{
								label:
									setting.label === undefined
										? null
										: translated(setting.label),
								choices: (setting.choices ?? []).map((choice) => ({
									value: choice.value,
									label: translated(choice.label),
								})),
							},
						] as const,
				);
			}),
		),
	};
}

function translatorOf(
	messages: Readonly<Record<string, string>>,
): (key: string) => string {
	return (key) => messages[key] ?? key;
}

function isComponent(value: unknown): boolean {
	return (
		typeof value === "function" || (isRecord(value) && "$$typeof" in value)
	);
}

function component<Props>() {
	return z.custom<ComponentType<Props>>(isComponent);
}

const clientPluginSchema = z.object({
	messages: z.record(z.enum(LOCALES), z.record(z.string(), z.string())),
	views: z
		.array(
			z.object({
				id: z.string(),
				title: z.string(),
				component: component<Record<string, never>>(),
				regions: z.tuple([z.enum(REGIONS)], z.enum(REGIONS)),
			}),
		)
		.optional(),
	layout: component<LayoutProps>().optional(),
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
					.optional(),
			}),
		)
		.optional(),
});

type ClientPluginDefinition = z.infer<typeof clientPluginSchema>;

type LoadedClientPlugin = {
	readonly plugin: string;
	readonly definition: ClientPluginDefinition;
};

async function loadClientPlugin(
	plugin: string,
	load: () => Promise<unknown>,
): Promise<LoadedClientPlugin> {
	const module = await load();
	const definition = clientPluginSchema.safeParse(
		isRecord(module) ? module.default : undefined,
	);
	if (!definition.success) throw new InvalidClientPluginError(plugin);
	return { plugin, definition: definition.data };
}
