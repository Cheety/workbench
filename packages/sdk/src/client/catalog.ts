import type { Shortcut } from "../shortcut.ts";
import type { AllowedRegions, Region, RegionPlace } from "./layout.ts";
import type { Messages, Translations } from "./locale.ts";

export type ViewDeclaration<M extends Messages, Id extends string = string> = {
	readonly id: Id;
	readonly title: keyof M & string;
	readonly regions: AllowedRegions;
};

export type RegionContributionDeclaration<Id extends string = string> = {
	readonly id: Id;
	readonly region: Region;
	readonly place: RegionPlace;
	readonly order?: number;
};

export type SettingChoice = string | number | boolean | null;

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

export type OperationCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "operation";
	readonly id: Id;
	readonly operation: string;
};

export type ClientCommandDeclaration<
	M extends Messages,
	Id extends string = string,
> = CommandDeclarationBase<M> & {
	readonly kind: "client";
	readonly id: Id;
};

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
