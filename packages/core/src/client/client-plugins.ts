import { isShortcut, type Shortcut, shortcut } from "@workbench/sdk";
import {
	type CommandContext,
	type LayoutProps,
	LOCALES,
	type Locale,
	REGION_PLACES,
	REGIONS,
	type Region,
	type RegionPlace,
	type SettingChoice,
	type ShellView,
} from "@workbench/sdk/client";
import type { ComponentType } from "react";
import { z } from "zod";
import { CAMEL_CASE, type CommandName, commandName } from "../command-name.ts";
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

export type CommandAction =
	| {
			readonly kind: "operation";
			readonly operation: string;
			readonly input: () => unknown;
	  }
	| {
			readonly kind: "client";
			readonly run: (shell: CommandContext) => void;
	  };

export type ShellCommand = {
	readonly id: CommandName;
	readonly title: string;
	readonly defaultShortcut: Shortcut | null;
	readonly action: CommandAction;
};

/** A region contribution of an active plugin, named `<plugin>.<id>`. */
export type RegionContribution = {
	readonly id: string;
	readonly region: Region;
	readonly place: RegionPlace;
	readonly component: ComponentType;
};

export type ClientPlugins = {
	readonly layouts: readonly LayoutPlugin[];
	readonly views: readonly ShellView[];
	readonly settingLabels: SettingLabelCatalog;
	readonly commands: readonly ShellCommand[];
	/** In the order the shell shows them in each place. */
	readonly contributions: readonly RegionContribution[];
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
		commands: loaded.flatMap(({ plugin, definition }) => {
			const messages = definition.messages[locale];
			return (definition.commands ?? []).map((command) => ({
				id: commandName(`${plugin}.${command.id}`),
				title: translatorOf(messages)(command.title),
				defaultShortcut: command.shortcut ?? null,
				action: actionOf(plugin, command, messages),
			}));
		}),
		contributions: loaded
			.flatMap(({ plugin, definition }) =>
				(definition.contributions ?? []).map(
					({ id, region, place, order, component }) => ({
						order,
						contribution: { id: `${plugin}.${id}`, region, place, component },
					}),
				),
			)
			.toSorted(byOrderThenName)
			.map(({ contribution }) => contribution),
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

function actionOf(
	plugin: string,
	command: DeclaredCommand,
	messages: Readonly<Record<string, string>>,
): CommandAction {
	switch (command.kind) {
		case "operation":
			return {
				kind: "operation",
				operation: `${plugin}.${command.operation}`,
				input: () => command.input(messages),
			};
		case "client":
			return {
				kind: "client",
				run: (shell) =>
					command.run({
						openView: (viewId) => shell.openView(`${plugin}.${viewId}`),
					}),
			};
	}
}

type OrderedContribution = {
	readonly order: number;
	readonly contribution: RegionContribution;
};

function byOrderThenName(
	first: OrderedContribution,
	second: OrderedContribution,
): number {
	if (first.order !== second.order) return first.order - second.order;
	const firstName = first.contribution.id;
	const secondName = second.contribution.id;
	if (firstName === secondName) return 0;
	return firstName < secondName ? -1 : 1;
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

const commandBase = {
	id: z.string().regex(CAMEL_CASE),
	title: z.string(),
	shortcut: z.string().refine(isShortcut).transform(shortcut).optional(),
};

const commandSchema = z.discriminatedUnion("kind", [
	z.object({
		...commandBase,
		kind: z.literal("operation"),
		operation: z.string().regex(CAMEL_CASE),
		input: z.custom<(messages: Readonly<Record<string, string>>) => unknown>(
			(value) => typeof value === "function",
		),
	}),
	z.object({
		...commandBase,
		kind: z.literal("client"),
		run: z.custom<(context: CommandContext) => void>(
			(value) => typeof value === "function",
		),
	}),
]);

type DeclaredCommand = z.infer<typeof commandSchema>;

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
	commands: z.array(commandSchema).optional(),
	contributions: z
		.array(
			z.object({
				id: z.string().regex(CAMEL_CASE),
				region: z.enum(REGIONS),
				place: z.enum(REGION_PLACES),
				order: z.number().int().default(0),
				component: component<Record<string, never>>(),
			}),
		)
		.refine(
			(contributions) =>
				new Set(contributions.map(({ id }) => id)).size ===
				contributions.length,
		)
		.optional(),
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
