import type { Region } from "@workbench/sdk/client";
import type { DockviewApi } from "dockview-react";
import { useEffect, useRef } from "react";
import type { DockingLayout } from "./docking-layout.ts";

/**
 * Attaches the dock of `region` to the docking layout while the region is
 * mounted. Returns the function that takes the dock once it is ready.
 */
export function useRegionAttachment(
	docking: DockingLayout,
	region: Region,
): (api: DockviewApi) => void {
	const ready = useRef<DockviewApi | null>(null);
	useEffect(() => {
		// DockviewReact calls onReady in its own effect, which runs before this
		// one; StrictMode replays this effect, so it attaches again after the
		// detach of its cleanup.
		const api = ready.current;
		if (api === null) return;
		docking.attach(region, api);
		return () => docking.detach(region, api);
	}, [docking, region]);
	return (api) => {
		ready.current = api;
	};
}
