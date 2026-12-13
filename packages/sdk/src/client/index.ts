import type { ComponentType } from "react";
import type { ClientCatalog } from "./catalog.ts";
import type { AllowedRegions, LayoutApi } from "./layout.ts";
import type { Messages } from "./locale.ts";

export { ACTOR_KINDS, type Actor, type ActorKind } from "../actor.ts";
export {
	type ActorId,
	actorId,
	InvalidActorIdError,
	isActorId,
} from "../actor-id.ts";
export {
	InvalidShortcutError,
	type Shortcut,
	shortcut,
} from "../shortcut.ts";
export {
	InvalidWorkspaceIdError,
	isWorkspaceId,
	type WorkspaceId,
	workspaceId,
} from "../workspace-id.ts";
export * from "./catalog.ts";
export * from "./layout.ts";
export * from "./locale.ts";
export * from "./workspace.ts";

/** A view as the shell hands it to the layout: `id` is `<plugin>.<view>`, `title` already translated. */
export type ShellView = {
	readonly id: string;
	readonly title: string;
	readonly component: ComponentType;
	readonly regions: AllowedRegions;
};

/** Props the shell passes to the layout component of the active layout plugin after sign-in. */
export type LayoutProps = {
	readonly views: readonly ShellView[];
	readonly user: { readonly name: string };
	readonly logOut: () => void;
	readonly layout: LayoutApi;
};

export type CommandContext = {
	/** Shows or opens a view of the calling plugin by its local catalog ID (without `<plugin>.`). */
	readonly openView: (viewId: string) => void;
};

/** Code of an operation command: builds the operation input from the plugin's full `messages` in the active locale. */
export type OperationCommandCode<M extends Messages> = {
	input(messages: M): unknown;
};

/** Code of a client command: runs in the browser with the shell's `CommandContext`. */
export type ClientCommandCode = {
	/**
	 * Runs the command. The shell awaits a returned promise and reports its
	 * rejection, like a synchronous throw, as a failed command.
	 */
	readonly run: (context: CommandContext) => void | Promise<void>;
};

type CodeOf<Id extends string, Code> = [Id] extends [never]
	? { readonly [Key in never]: never }
	: { readonly [Key in Id]: Code };

type CodeEntry<Key extends string, Ids extends string, Code> = [Ids] extends [
	never,
]
	? { readonly [K in Key]?: Code }
	: { readonly [K in Key]: Code };

/**
 * Code of a client part for the IDs its `ClientCatalog` declares: a component
 * per view and per region contribution, `{ input }` per operation command,
 * `{ run }` per client command and, when `catalog.layout` is `true`, `layout`.
 * Sections without declared IDs may be omitted.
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
 * Client part as the shell loads its chunk: the full `messages` of the catalog
 * (so `OperationCommandCode.input` and views see every key) and the code by
 * local ID.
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
 * Pairs the catalog of a client part with its code. Exported as the default
 * export of the module `package.json` names under `workbench.plugin.client`;
 * the shell loads that chunk only once it opens a view, renders a region
 * contribution, runs a command or shows the layout.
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

type ClientPluginCodeShape = {
	readonly views?: ClientPlugin["views"];
	readonly commands?: ClientPlugin["commands"];
	readonly contributions?: ClientPlugin["contributions"];
	readonly layout?: ComponentType<LayoutProps>;
};
