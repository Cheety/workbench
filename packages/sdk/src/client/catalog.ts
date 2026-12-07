import type { Shortcut } from "../shortcut.ts";
import type { AllowedRegions, Region, RegionPlace } from "./layout.ts";
import type { Catalog, Messages } from "./locale.ts";

/**
 * A view the plugin offers: its title as the key of a text in `messages` and
 * the regions it may stand in, the first being where the shell opens it.
 */
export type ViewDeclaration<M extends Messages, Id extends string = string> = {
	readonly id: Id;
	readonly title: keyof M & string;
	readonly regions: AllowedRegions;
};

/**
 * A component the plugin shows at `place` in `region`; the shell orders the
 * contributions of a place by `order` (default 0), then by name.
 */
export type RegionContributionDeclaration<Id extends string = string> = {
	readonly id: Id;
	readonly region: Region;
	readonly place: RegionPlace;
	readonly order?: number;
};

/** A choice of a setting, as its JSON Schema lists it in `enum`. */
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

type CommandDeclarationBase<M extends Messages> = {
	readonly title: keyof M & string;
	readonly shortcut?: Shortcut;
};

/** A command that calls the operation `operation` of its own plugin. */
export type OperationCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "operation";
	readonly id: Id;
	readonly operation: string;
};

/** A command that runs code of the client part in the browser. */
export type ClientCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "client";
	readonly id: Id;
};

/**
 * What a client part contributes, as data: the shell shows navigation,
 * command palette, shortcuts, setting labels and the places of contributions
 * from it before it loads the code of the plugin. `messages` holds every text
 * of the client part; the build passes on only the texts the catalog names.
 * `layout: true` says the code provides a layout.
 */
export type ClientCatalogDefinition<
	M extends Messages,
	Views extends string,
	OperationCommands extends string,
	ClientCommands extends string,
	Contributions extends string,
	HasLayout extends boolean,
> = {
	readonly messages: Catalog<M>;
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
 * The catalog of a client part, as `defineClientCatalog` returns it. The type
 * parameters carry the IDs the code of the client part must provide.
 */
export type ClientCatalog<
	M extends Messages = Messages,
	Views extends string = string,
	OperationCommands extends string = string,
	ClientCommands extends string = string,
	Contributions extends string = string,
	HasLayout extends boolean = boolean,
> = ClientCatalogDefinition<
	M,
	Views,
	OperationCommands,
	ClientCommands,
	Contributions,
	HasLayout
>;

/**
 * Declares the catalog of a client part. The module that exports it as its
 * default holds only data: it may import its texts as JSON and `shortcut`,
 * nothing that renders, because the build reads it without the browser.
 */
export function defineClientCatalog<
	M extends Messages,
	const Views extends string = never,
	const OperationCommands extends string = never,
	const ClientCommands extends string = never,
	const Contributions extends string = never,
	const HasLayout extends boolean = false,
>(
	catalog: ClientCatalogDefinition<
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
