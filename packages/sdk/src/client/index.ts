import type { ComponentType } from "react";
import type { Catalog, Messages } from "./locale.ts";

export * from "./locale.ts";

export type ViewDefinition<M extends Messages> = {
	readonly id: string;
	readonly title: keyof M & string;
	readonly component: ComponentType;
};

export type ShellView = {
	readonly id: string;
	readonly title: string;
	readonly component: ComponentType;
};

export type LayoutProps = {
	readonly views: readonly ShellView[];
	readonly user: { readonly name: string };
	readonly logOut: () => void;
};

export type ClientPluginDefinition<M extends Messages> = {
	readonly messages: Catalog<M>;
	readonly views?: readonly ViewDefinition<M>[];
	readonly layout?: ComponentType<LayoutProps>;
};

export function defineClientPlugin<M extends Messages>(
	definition: ClientPluginDefinition<M>,
): ClientPluginDefinition<M> {
	return definition;
}
