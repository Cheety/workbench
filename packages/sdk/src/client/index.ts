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

export type OperationCommandCode<M extends Messages> = {
	input(messages: M): unknown;
};

export type ClientCommandCode = {
	readonly run: (context: CommandContext) => void;
};

type CodeOf<Id extends string, Code> = [Id] extends [never]
	? { readonly [Key in never]: never }
	: { readonly [Key in Id]: Code };

type CodeEntry<Key extends string, Ids extends string, Code> = [Ids] extends [
	never,
]
	? { readonly [K in Key]?: Code }
	: { readonly [K in Key]: Code };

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

export type ClientPlugin = {
	readonly messages: ClientCatalog["messages"];
	readonly views: Readonly<Record<string, ComponentType>>;
	readonly commands: Readonly<
		Record<string, OperationCommandCode<Messages> | ClientCommandCode>
	>;
	readonly contributions: Readonly<Record<string, ComponentType>>;
	readonly layout: ComponentType<LayoutProps> | null;
};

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
