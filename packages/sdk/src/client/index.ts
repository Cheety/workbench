import type { ComponentType } from "react";
import type { ClientCatalog } from "./catalog.ts";
import type { AllowedRegions, LayoutApi } from "./layout.ts";
import type { Messages } from "./locale.ts";

export {
	InvalidShortcutError,
	type Shortcut,
	shortcut,
} from "../shortcut.ts";
export * from "./catalog.ts";
export * from "./layout.ts";
export * from "./locale.ts";
export * from "./workspace.ts";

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

export type CommandContext = {
	readonly openView: (viewId: string) => void;
};

/** The code of an operation command: the input it passes to its operation. */
export type OperationCommandCode<M extends Messages> = {
	// A method, so the code for the texts of one plugin fits the shell's view of any texts.
	input(messages: M): unknown;
};

/** The code of a client command: what it does in the browser. */
export type ClientCommandCode = {
	readonly run: (context: CommandContext) => void;
};

type CodeOf<Id extends string, Code> = [Id] extends [never]
	? { readonly [Key in never]: never }
	: { readonly [Key in Id]: Code };

/** `Key` holds `Code`, required as soon as the catalog declares one of `Ids`. */
type CodeEntry<Key extends string, Ids extends string, Code> = [Ids] extends [
	never,
]
	? { readonly [K in Key]?: Code }
	: { readonly [K in Key]: Code };

/**
 * The code of a client part for the IDs its catalog declares: a component per
 * view and per region contribution, `input` per operation command, `run` per
 * client command and, if the catalog says `layout: true`, the layout.
 */
export type ClientPluginCode<
	M extends Messages,
	Views extends string,
	OperationCommands extends string,
	ClientCommands extends string,
	Contributions extends string,
	HasLayout extends boolean,
> = CodeEntry<"views", Views, CodeOf<Views, ComponentType>> &
	CodeEntry<
		"commands",
		OperationCommands | ClientCommands,
		CodeOf<OperationCommands, OperationCommandCode<M>> &
			CodeOf<ClientCommands, ClientCommandCode>
	> &
	CodeEntry<
		"contributions",
		Contributions,
		CodeOf<Contributions, ComponentType>
	> &
	(true extends HasLayout
		? { readonly layout: ComponentType<LayoutProps> }
		: { readonly layout?: never });

/**
 * The client part as the shell loads it: the texts of the catalog, so `input`
 * of an operation command sees every text, and the code by ID.
 */
export type ClientPlugin = {
	readonly messages: ClientCatalog["messages"];
	readonly views: Readonly<Record<string, ComponentType>>;
	readonly commands: Readonly<
		Record<string, OperationCommandCode<Messages> | ClientCommandCode>
	>;
	readonly contributions: Readonly<Record<string, ComponentType>>;
	readonly layout: ComponentType<LayoutProps> | null;
};

/**
 * Pairs the catalog of a client part with its code. The module of the client
 * part exports the result as its default; the shell loads it only once it
 * opens a view, renders a contribution, runs a command or shows the layout.
 */
export function defineClientPlugin<
	M extends Messages,
	Views extends string,
	OperationCommands extends string,
	ClientCommands extends string,
	Contributions extends string,
	HasLayout extends boolean,
>(
	catalog: ClientCatalog<
		M,
		Views,
		OperationCommands,
		ClientCommands,
		Contributions,
		HasLayout
	>,
	code: NoInfer<
		ClientPluginCode<
			M,
			Views,
			OperationCommands,
			ClientCommands,
			Contributions,
			HasLayout
		>
	> &
		ClientPluginCodeShape,
): ClientPlugin {
	return {
		messages: catalog.messages,
		views: code.views ?? {},
		commands: code.commands ?? {},
		contributions: code.contributions ?? {},
		layout: code.layout ?? null,
	};
}

/** What any code of a client part looks like, whatever its catalog declares. */
type ClientPluginCodeShape = {
	readonly views?: ClientPlugin["views"];
	readonly commands?: ClientPlugin["commands"];
	readonly contributions?: ClientPlugin["contributions"];
	readonly layout?: ComponentType<LayoutProps>;
};
