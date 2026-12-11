import type { ComponentType } from "react";

/** Fixed regions of a layout, in reading order. */
export const REGIONS = [
	"topbar",
	"navigation",
	"main",
	"sidebar",
	"statusBar",
] as const;

export type Region = (typeof REGIONS)[number];

/**
 * Places around the views of a region where plugins render region
 * contributions: `"header"`, then `"toolbar"` above the views, and `"footer"`
 * below them.
 */
export const REGION_PLACES = ["header", "toolbar", "footer"] as const;

export type RegionPlace = (typeof REGION_PLACES)[number];

/**
 * Non-empty list of regions a view may run in, the first being where it opens.
 * Any region left out refuses the view, both by drag and by keyboard.
 */
export type AllowedRegions = readonly [Region, ...Region[]];

export type RegionProps = {
	readonly region: Region;
};

/**
 * Given to a layout component in `LayoutProps.layout`. The layout places a
 * `<Region region={...} />` for each region it provides; the shell fills it
 * with views and lets the user drag, split, float, pop out and close them.
 */
export type LayoutApi = {
	readonly Region: ComponentType<RegionProps>;
	/** Focuses the view `<plugin>.<id>`, or opens it in its first allowed region that the layout provides. */
	readonly openView: (viewId: string) => void;
};

/** Where a view runs right now, as `useLayout()` from `@workbench/ui` reports it. */
export type ViewLayout = {
	readonly region: Region;
	/** `true` while the view is too small for its full presentation. */
	readonly isCompact: boolean;
};
