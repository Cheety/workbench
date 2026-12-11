import type { ViewLayout } from "@workbench/sdk/client";
import { createContext, useContext } from "react";

const ViewLayoutContext = createContext<ViewLayout | null>(null);

/**
 * Supplies the `ViewLayout` read by `useLayout()`. Exported only from
 * `@workbench/ui/shell` for the shell; plugin client parts may import
 * `@workbench/ui` alone.
 */
export const ViewLayoutProvider = ViewLayoutContext.Provider;

export class ViewOutsideLayoutError extends Error {
	constructor() {
		super("useLayout() was called outside of a view the layout shows");
		this.name = "ViewOutsideLayoutError";
	}
}

/**
 * Placement of the calling view in the layout; throws `ViewOutsideLayoutError`
 * outside a view the layout renders.
 */
export function useLayout(): ViewLayout {
	const layout = useContext(ViewLayoutContext);
	if (layout === null) throw new ViewOutsideLayoutError();
	return layout;
}
