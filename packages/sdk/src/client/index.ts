import type { ComponentType } from "react";
import type { Shortcut } from "../shortcut.ts";
import type {
	AllowedRegions,
	LayoutApi,
	Region,
	RegionPlace,
} from "./layout.ts";
import type { Catalog, Messages } from "./locale.ts";

export {
	InvalidShortcutError,
	type Shortcut,
	shortcut,
} from "../shortcut.ts";
export * from "./layout.ts";
export * from "./locale.ts";

export type ViewDefinition<M extends Messages> = {
	readonly id: string;
	readonly title: keyof M & string;
	readonly component: ComponentType;
	readonly regions: AllowedRegions;
};

/**
 * What a plugin shows in the header, the toolbar or the footer of a region,
 * with or without a view of its own. The shell shows the contributions of one
 * place by `order`, lowest first (without one 0), then by their name
 * `<plugin>.<id>`; `id` is camelCase.
 */
export type RegionContributionDefinition = {
	readonly id: string;
	readonly region: Region;
	readonly place: RegionPlace;
	readonly order?: number;
	readonly component: ComponentType;
};

export type ShellView = {
	readonly id: string;
	readonly title: string;
	readonly component: ComponentType;
	readonly regions: AllowedRegions;
};

export type LayoutProps = {
	readonly views: readonly ShellView[];
	readonly user: { readonly name: string };
	readonly logOut: () => void;
	readonly layout: LayoutApi;
};

/** A value of a choice in a setting, as its JSON Schema lists it in `enum`. */
export type SettingChoice = string | number | boolean | null;

/**
 * The texts the settings of the shell show for a setting the plugin declares
 * on the server under `key`: its label and the label of each choice, each as
 * the key of a text in `messages`. Without one, the shell shows the title of
 * the schema or the name of the setting, and the value of the choice.
 */
export type SettingLabelsDefinition<M extends Messages> = {
	readonly key: string;
	readonly label?: keyof M & string;
	readonly choices?: readonly {
		readonly value: SettingChoice;
		readonly label: keyof M & string;
	}[];
};

export type CommandContext = {
	readonly openView: (viewId: string) => void;
};

type CommandBase<M extends Messages> = {
	readonly id: string;
	readonly title: keyof M & string;
	readonly shortcut?: Shortcut;
};

export type OperationCommandDefinition<M extends Messages> = CommandBase<M> & {
	readonly kind: "operation";
	readonly operation: string;
	readonly input: (messages: M) => unknown;
};

export type ClientCommandDefinition<M extends Messages> = CommandBase<M> & {
	readonly kind: "client";
	readonly run: (context: CommandContext) => void;
};

export type CommandDefinition<M extends Messages> =
	| OperationCommandDefinition<M>
	| ClientCommandDefinition<M>;

export type ClientPluginDefinition<M extends Messages> = {
	readonly messages: Catalog<M>;
	readonly views?: readonly ViewDefinition<M>[];
	readonly commands?: readonly CommandDefinition<M>[];
	readonly contributions?: readonly RegionContributionDefinition[];
	readonly settings?: readonly SettingLabelsDefinition<M>[];
	readonly layout?: ComponentType<LayoutProps>;
};

export function defineClientPlugin<M extends Messages>(
	definition: ClientPluginDefinition<M>,
): ClientPluginDefinition<M> {
	return definition;
}
