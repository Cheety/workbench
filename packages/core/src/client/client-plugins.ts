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
import { findSettingNameOf } from "../setting-name.ts";
import type { PluginClient, ValidClientCatalog } from "./client-catalog.ts";
import { MissingChunkError, type PluginChunks } from "./plugin-chunks.ts";
import {
	lazyLayout,
	lazyPart,
	MissingPluginCodeError,
	type PartCode,
} from "./plugin-parts.tsx";

export type ActivePlugin = {
	readonly name: string;
	readonly client: PluginClient | null;
};

export function isSamePluginSet(
	loaded: readonly ActivePlugin[],
	active: readonly ActivePlugin[],
): boolean {
	return (
		loaded.length === active.length &&
		loaded.every(
			(plugin, index) =>
				plugin.name === active[index]?.name &&
				plugin.client?.chunk === active[index]?.client?.chunk,
		)
	);
}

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
export type SettingLabelsByName = ReadonlyMap<string, SettingLabels>;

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
	readonly settingLabels: SettingLabelsByName;
	readonly commands: readonly ShellCommand[];
	readonly contributions: readonly RegionContribution[];
};

type CatalogedPlugin = {
	readonly plugin: string;
	readonly catalog: ValidClientCatalog;
	readonly chunk: string;
};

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
				return catalog.settings.flatMap((setting) => {
					const name = findSettingNameOf(plugin, setting.key);
					// The instance lists no setting under a malformed name, so its labels reach nobody.
					if (name === undefined) return [];
					return [
						[
							name,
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
					];
				});
			}),
		),
	};
}

type CatalogedCommand = ValidClientCatalog["commands"][number];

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

async function loadCode<Code>(
	chunks: PluginChunks,
	chunk: string,
	part: PartCode<Code>,
): Promise<{ readonly code: ClientPlugin; readonly commandCode: Code }> {
	chunks.forgetFailure(chunk);
	const loaded = await chunks.load(chunk);
	switch (loaded.kind) {
		case "missing":
			throw new MissingChunkError(chunk, loaded.error);
		case "failed":
			throw loaded.error;
		case "loaded":
			break;
	}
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
	catalog: ValidClientCatalog,
	locale: Locale,
): (key: string) => string {
	const messages = catalog.messages[locale];
	return (key) => messages?.[key] ?? key;
}
