import { useEffect } from "react";
import type { DockingLayout } from "./docking-layout.ts";

/**
 * Starts the docking layout reporting how its regions are arranged, once the
 * layout that renders them is committed.
 */
export function useDockingReporting(docking: DockingLayout): void {
	// The effects of the regions below run first, so every region the layout
	// renders at once is attached when the docking layout starts reporting.
	useEffect(() => docking.startReporting(), [docking]);
}
