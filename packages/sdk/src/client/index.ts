import type { ComponentType } from "react";
import type { AllowedRegions, LayoutApi } from "./layout.ts";
import type { Catalog, Messages } from "./locale.ts";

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
