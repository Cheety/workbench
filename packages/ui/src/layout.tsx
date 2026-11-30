import type { ViewLayout } from "@workbench/sdk/client";
import { createContext, useContext } from "react";

const ViewLayoutContext = createContext<ViewLayout | null>(null);

export const ViewLayoutProvider = ViewLayoutContext.Provider;

export class ViewOutsideLayoutError extends Error {
	constructor() {
		super("useLayout() was called outside of a view the layout shows");
		this.name = "ViewOutsideLayoutError";
	}
}

/** The place of the calling view in the layout; only a view the layout shows may call it. */
export function useLayout(): ViewLayout {
	const layout = useContext(ViewLayoutContext);
	if (layout === null) throw new ViewOutsideLayoutError();
	return layout;
}
