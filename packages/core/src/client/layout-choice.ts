import type { LayoutPlugin } from "./client-plugins.ts";

export const DEFAULT_LAYOUT_PLUGIN = "workbench/default-layout";

export type ChosenLayout = {
	readonly layout: LayoutPlugin;
	readonly replacesDefault: boolean;
};

export function chooseLayout(
	layouts: readonly LayoutPlugin[],
	preferredPlugin: string | null,
): ChosenLayout | null {
	const layout =
		layouts.find(({ plugin }) => plugin === preferredPlugin) ?? layouts[0];
	if (layout === undefined) return null;
	return {
		layout,
		replacesDefault: layout.plugin !== DEFAULT_LAYOUT_PLUGIN,
	};
}
