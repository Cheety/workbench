import type { Address } from "./workspace-layout.ts";

const WORKSPACE_PARAMETER = "workspace";

const WORKSPACE_LAYOUT_PARAMETER = "layout";

/** Reads the workspace and the workspace layout from the query of an address. */
export function readAddress(search: string): Address {
	const parameters = new URLSearchParams(search);
	return {
		workspace: parameters.get(WORKSPACE_PARAMETER),
		workspaceLayout: parameters.get(WORKSPACE_LAYOUT_PARAMETER),
	};
}

/** The query that opens a workspace layout, relative to the shell. */
export function workspaceLayoutAddress(
	workspace: string,
	workspaceLayout: string,
): string {
	const parameters = new URLSearchParams({
		[WORKSPACE_PARAMETER]: workspace,
		[WORKSPACE_LAYOUT_PARAMETER]: workspaceLayout,
	});
	return `?${parameters}`;
}

/** The address that names the workspace shown and the workspace layout open in it, if any. */
export function addressShowing(
	current: URL,
	workspace: string,
	workspaceLayout: string | null,
): URL {
	const address = new URL(current);
	address.searchParams.set(WORKSPACE_PARAMETER, workspace);
	if (workspaceLayout === null)
		address.searchParams.delete(WORKSPACE_LAYOUT_PARAMETER);
	else address.searchParams.set(WORKSPACE_LAYOUT_PARAMETER, workspaceLayout);
	return address;
}
