import type { ComponentType } from "react";
import type { Catalog, Messages } from "./locale.ts";

export * from "./locale.ts";

/** A view a plugin contributes; its title is the key of a text in the plugin's catalog. */
export type ViewDefinition<M extends Messages> = {
	readonly id: string;
	readonly title: keyof M & string;
	readonly component: ComponentType;
};

/** A view as the shell hands it to the layout: `id` is `<plugin>.<view>`, the title translated. */
export type ShellView = {
	readonly id: string;
	readonly title: string;
	readonly component: ComponentType;
};

/** What the shell hands to the layout of the active layout plugin after the login. */
export type LayoutProps = {
	readonly views: readonly ShellView[];
	readonly user: { readonly name: string };
	readonly logOut: () => void;
};

/**
 * The client part of a plugin, the default export of the module its
 * `package.json` names under `workbench.plugin.client`.
 */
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
