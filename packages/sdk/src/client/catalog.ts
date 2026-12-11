import type { Shortcut } from "../shortcut.ts";
import type { AllowedRegions, Region, RegionPlace } from "./layout.ts";
import type { Messages, Translations } from "./locale.ts";

/**
 * A view the plugin offers: `id` names it within the plugin (the shell
 * addresses it as `<plugin>.<id>`), `title` is a key in `messages`, and
 * `regions` lists its allowed regions, the first being where it opens.
 */
export type ViewDeclaration<M extends Messages, Id extends string = string> = {
	readonly id: Id;
	readonly title: keyof M & string;
	readonly regions: AllowedRegions;
};

/**
 * A component the plugin renders at `place` in `region`, even without a view
 * of its own. `id` is camelCase and unique among the plugin's region
 * contributions; the shell orders contributions at the same place by integer
 * `order` ascending (default `0`), then by `<plugin>.<id>`.
 */
export type RegionContributionDeclaration<Id extends string = string> = {
	readonly id: Id;
	readonly region: Region;
	readonly place: RegionPlace;
	readonly order?: number;
};

/** A primitive choice of a setting, as its JSON Schema lists it in `enum`. */
export type SettingChoice = string | number | boolean | null;

/**
 * Translated labels the shell's settings UI shows for the setting the plugin
 * declares in its plugin definition under `key`: `label` for the setting and
 * `choices` for `enum` values, each as a key in `messages`. Without them, the
 * shell falls back to the JSON Schema `title` or `<plugin>.<key>`, and to the
 * raw choice value.
 */
export type SettingLabelsDefinition<M extends Messages> = {
	readonly key: string;
	readonly label?: keyof M & string;
	readonly choices?: readonly {
		readonly value: SettingChoice;
		readonly label: keyof M & string;
	}[];
};

type CommandDeclarationBase<M extends Messages> = {
	readonly title: keyof M & string;
	readonly shortcut?: Shortcut;
};

/**
 * A command (`<plugin>.<id>`, `id` in camelCase) that calls the operation
 * `<plugin>.<operation>` (`operation` in camelCase) on the shown workspace;
 * `shortcut` is the default shortcut until the user sets a personal one
 * (`"Ctrl+K"` is reserved for opening the command palette and silently
 * ignored). The shell offers it only while the user may execute the operation
 * there.
 */
export type OperationCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "operation";
	readonly id: Id;
	readonly operation: string;
};

/**
 * A command (`<plugin>.<id>`, `id` in camelCase) that runs a client action in
 * the shell without calling an operation; `shortcut` is the default shortcut
 * until the user sets a personal one (`"Ctrl+K"` is reserved for opening the
 * command palette and silently ignored).
 */
export type ClientCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "client";
	readonly id: Id;
};

/**
 * Data describing what a client part contributes, read by the build and served
 * to the shell before the plugin's client chunk loads. `messages` holds every
 * translation of the client part (the built catalog retains only keys named by
 * views, commands and settings; the full `messages` stay in the client chunk).
 * `layout: true` declares that the code provides a layout. The type parameters
 * carry the declared IDs that `defineClientPlugin` requires in `code`.
 */
export type ClientCatalog<
	M extends Messages = Messages,
	Views extends string = string,
	OperationCommands extends string = string,
	ClientCommands extends string = string,
	Contributions extends string = string,
	HasLayout extends boolean = boolean,
> = {
	readonly messages: Translations<M>;
	readonly views?: readonly ViewDeclaration<M, Views>[];
	readonly commands?: readonly (
		| OperationCommandDeclaration<M, OperationCommands>
		| ClientCommandDeclaration<M, ClientCommands>
	)[];
	readonly contributions?: readonly RegionContributionDeclaration<Contributions>[];
	readonly settings?: readonly SettingLabelsDefinition<M>[];
	readonly layout?: HasLayout;
};

/**
 * Declares the catalog of a client part, exported as the default export of the
 * module `package.json` names under `workbench.plugin.catalog`. Because the
 * build and instance load that module outside the browser, it must hold data
 * only (such as JSON translations and `shortcut()`) and import nothing that
 * renders.
 */
export function defineClientCatalog<
	M extends Messages,
	const Views extends string = never,
	const OperationCommands extends string = never,
	const ClientCommands extends string = never,
	const Contributions extends string = never,
	const HasLayout extends boolean = false,
>(
	catalog: ClientCatalog<
		M,
		Views,
		OperationCommands,
		ClientCommands,
		Contributions,
		HasLayout
	>,
): ClientCatalog<
	M,
	Views,
	OperationCommands,
	ClientCommands,
	Contributions,
	HasLayout
> {
	return catalog;
}
