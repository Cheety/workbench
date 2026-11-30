import type { ComponentType } from "react";

/** The fixed areas of a layout, in reading order. */
export const REGIONS = [
	"topbar",
	"navigation",
	"main",
	"sidebar",
	"statusBar",
] as const;

export type Region = (typeof REGIONS)[number];

/**
 * The regions a view runs in, the first of them where it opens. A region the
 * list leaves out refuses the view, by drag and by keyboard.
 */
export type AllowedRegions = readonly [Region, ...Region[]];

export type RegionProps = {
	readonly region: Region;
};

/**
 * What the shell gives a layout to arrange views (`ctx.layout`). The layout
 * places a `Region` for each region it provides; the shell fills it with the
 * views that open there, and the user drags, splits, floats, pops out and
 * closes them inside it.
 */
export type LayoutApi = {
	readonly Region: ComponentType<RegionProps>;
	/** Shows the view, or opens a closed one in its first allowed region the layout provides. */
	readonly openView: (viewId: string) => void;
};

/** Where a view runs right now, as `useLayout()` from `@workbench/ui` tells it. */
export type ViewLayout = {
	readonly region: Region;
	/** True while the view is too small for its full presentation. */
	readonly isCompact: boolean;
};
