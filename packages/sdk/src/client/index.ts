import type { ComponentType } from "react";
import type { Shortcut } from "../shortcut.ts";
import type { AllowedRegions, LayoutApi } from "./layout.ts";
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

/** What a client action of a command may do in the shell. */
export type CommandContext = {
	/** Shows a view of the plugin, by the id its definition gives it. */
	readonly openView: (viewId: string) => void;
};

type CommandBase<M extends Messages> = {
	/** The id in camelCase; the shell names the command `<plugin>.<id>`. */
	readonly id: string;
	readonly title: keyof M & string;
	/** The shortcut every user has until they choose one of their own. */
	readonly shortcut?: Shortcut;
};

/**
 * A command that calls an operation of the plugin, named in camelCase, on the
 * workspace shown, with the input the function makes from the texts of the
 * user's language. The shell offers it only to a user who may call the
 * operation there.
 */
export type OperationCommandDefinition<M extends Messages> = CommandBase<M> & {
	readonly kind: "operation";
	readonly operation: string;
	readonly input: (messages: M) => unknown;
};

/** A command that only acts in the shell. */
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
	readonly settings?: readonly SettingLabelsDefinition<M>[];
	readonly layout?: ComponentType<LayoutProps>;
};

export function defineClientPlugin<M extends Messages>(
	definition: ClientPluginDefinition<M>,
): ClientPluginDefinition<M> {
	return definition;
}
