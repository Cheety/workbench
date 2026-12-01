import {
	type LayoutProps,
	LOCALES,
	type Locale,
	REGIONS,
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

export type ClientPlugins = {
	readonly layouts: readonly LayoutPlugin[];
	readonly views: readonly ShellView[];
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
	};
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
