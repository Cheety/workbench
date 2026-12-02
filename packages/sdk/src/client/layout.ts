import type { ComponentType } from "react";

export const REGIONS = [
	"topbar",
	"navigation",
	"main",
	"sidebar",
	"statusBar",
] as const;

export type Region = (typeof REGIONS)[number];

/**
 * The places of a region around its views where plugins contribute: above
 * them `header`, then `toolbar`, and below them `footer`.
 */
export const REGION_PLACES = ["header", "toolbar", "footer"] as const;

export type RegionPlace = (typeof REGION_PLACES)[number];

export type AllowedRegions = readonly [Region, ...Region[]];

export type RegionProps = {
	readonly region: Region;
};

export type LayoutApi = {
	readonly Region: ComponentType<RegionProps>;
	readonly openView: (viewId: string) => void;
};

export type ViewLayout = {
	readonly region: Region;
	readonly isCompact: boolean;
};
