import type { Shortcut } from "@workbench/sdk";
import type {
	ClientCommandCode,
	ClientPlugin,
	CommandContext,
	LayoutProps,
	Locale,
	Messages,
	OperationCommandCode,
	Region,
	RegionPlace,
	SettingChoice,
	ShellView,
} from "@workbench/sdk/client";
import type { ComponentType } from "react";
import { type CommandName, commandName } from "../command-name.ts";
import type { ClientCatalogData, PluginClient } from "./client-catalog.ts";
import type { PluginChunks } from "./plugin-chunks.ts";
import {
	lazyLayout,
	lazyPart,
	MissingPluginCodeError,
	type PartCode,
} from "./plugin-parts.tsx";

/** An active plugin as `GET /api/plugins` lists it, with its client part if it has one. */
export type ActivePlugin = {
	readonly name: string;
	readonly client: PluginClient | null;
};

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

/**
 * What a command does. Both kinds load the code of their plugin first and
 * reject if it cannot be loaded or lacks the code of the command.
 */
export type CommandAction =
	| {
			readonly kind: "operation";
			readonly operation: string;
			readonly input: () => Promise<unknown>;
	  }
	| {
			readonly kind: "client";
			readonly run: (shell: CommandContext) => Promise<void>;
	  };

export type ShellCommand = {
	readonly id: CommandName;
	readonly title: string;
	readonly defaultShortcut: Shortcut | null;
	readonly action: CommandAction;
};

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
	readonly contributions: readonly RegionContribution[];
};

type CatalogedPlugin = {
	readonly plugin: string;
	readonly catalog: ClientCatalogData;
	readonly chunk: string;
};

/**
 * The views, commands, layouts, region contributions and setting labels of
 * the active plugins, from their catalogs alone: the code of a plugin is
 * loaded from its chunk only once one of them renders or runs.
 */
export function clientPluginsOf(
	active: readonly ActivePlugin[],
	chunks: PluginChunks,
	locale: Locale,
): ClientPlugins {
	const cataloged = active.flatMap(({ name, client }) =>
		client === null ? [] : [{ plugin: name, ...client }],
	);
	return {
		layouts: cataloged.flatMap(({ plugin, catalog, chunk }) =>
			catalog.layout ? [{ plugin, component: lazyLayout(chunks, chunk) }] : [],
		),
		views: cataloged.flatMap(({ plugin, catalog, chunk }) =>
			catalog.views.map((view) => ({
				id: `${plugin}.${view.id}`,
				title: translatorOf(catalog, locale)(view.title),
				component: lazyPart(chunks, chunk, {
					id: view.id,
					of: (code) => ownCode(code.views, view.id),
				}),
				regions: view.regions,
			})),
		),
		commands: cataloged.flatMap((cataloged) =>
			cataloged.catalog.commands.map((command) => ({
				id: commandName(`${cataloged.plugin}.${command.id}`),
				title: translatorOf(cataloged.catalog, locale)(command.title),
				defaultShortcut: command.shortcut ?? null,
				action: actionOf(cataloged, command, chunks, locale),
			})),
		),
		contributions: cataloged
			.flatMap(({ plugin, catalog, chunk }) =>
				catalog.contributions.map(({ id, region, place, order }) => ({
					order,
					contribution: {
						id: `${plugin}.${id}`,
						region,
						place,
						component: lazyPart(chunks, chunk, {
							id,
							of: (code) => ownCode(code.contributions, id),
						}),
					},
				})),
			)
			.toSorted(byOrderThenName)
			.map(({ contribution }) => contribution),
		settingLabels: new Map(
			cataloged.flatMap(({ plugin, catalog }) => {
				const translated = translatorOf(catalog, locale);
				return catalog.settings.map(
					(setting) =>
						[
							`${plugin}.${setting.key}`,
							{
								label:
									setting.label === undefined
										? null
										: translated(setting.label),
								choices: setting.choices.map((choice) => ({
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

type CatalogedCommand = ClientCatalogData["commands"][number];

function actionOf(
	{ plugin, chunk }: CatalogedPlugin,
	command: CatalogedCommand,
	chunks: PluginChunks,
	locale: Locale,
): CommandAction {
	switch (command.kind) {
		case "operation":
			return {
				kind: "operation",
				operation: `${plugin}.${command.operation}`,
				input: async () => {
					const { code, commandCode } = await loadCode(
						chunks,
						chunk,
						commandCodeOf(command.id, isOperationCommandCode),
					);
					return commandCode.input(code.messages[locale]);
				},
			};
		case "client":
			return {
				kind: "client",
				run: async (shell) => {
					const { commandCode } = await loadCode(
						chunks,
						chunk,
						commandCodeOf(command.id, isClientCommandCode),
					);
					await commandCode.run({
						openView: (viewId) => shell.openView(`${plugin}.${viewId}`),
					});
				},
			};
	}
}

type CommandCode = ClientPlugin["commands"][string];

function isOperationCommandCode(
	code: CommandCode,
): code is OperationCommandCode<Messages> {
	return "input" in code;
}

function isClientCommandCode(code: CommandCode): code is ClientCommandCode {
	return "run" in code;
}

/** The code of the command `id`, if the loaded code has it and it is of the kind `isKind` accepts. */
function commandCodeOf<Code extends CommandCode>(
	id: string,
	isKind: (code: CommandCode) => code is Code,
): PartCode<Code> {
	return {
		id,
		of: (code) => {
			const found = ownCode(code.commands, id);
			return found !== undefined && isKind(found) ? found : undefined;
		},
	};
}

/** Running a command is a new need for its chunk, so it retries a failed load. */
async function loadCode<Code>(
	chunks: PluginChunks,
	chunk: string,
	part: PartCode<Code>,
): Promise<{ readonly code: ClientPlugin; readonly commandCode: Code }> {
	chunks.forgetFailure(chunk);
	const loaded = await chunks.load(chunk);
	if (loaded.kind === "failed") throw loaded.error;
	const commandCode = part.of(loaded.code);
	if (commandCode === undefined)
		throw new MissingPluginCodeError(chunk, part.id);
	return { code: loaded.code, commandCode };
}

function ownCode<Code>(
	codeById: Readonly<Record<string, Code>>,
	id: string,
): Code | undefined {
	return Object.hasOwn(codeById, id) ? codeById[id] : undefined;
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
	catalog: ClientCatalogData,
	locale: Locale,
): (key: string) => string {
	const messages = catalog.messages[locale];
	return (key) => messages?.[key] ?? key;
}
