import type { ComponentType } from "react";

export const REGIONS = [
	"topbar",
	"navigation",
	"main",
	"sidebar",
	"statusBar",
] as const;

export type Region = (typeof REGIONS)[number];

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
