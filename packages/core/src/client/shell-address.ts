import type { WorkspaceLayoutKey } from "./workspace-api.ts";
import type { Address } from "./workspace-layout.ts";

/** The workspace the shell shows and the workspace layout open in it, if any. */
export type ShownAddress = {
	readonly workspace: string;
	readonly workspaceLayout: string | null;
};

const WORKSPACE_PARAMETER = "workspace";

const WORKSPACE_LAYOUT_PARAMETER = "layout";

const PAGE_PARAMETER = "page";

const PLUGIN_ADMINISTRATION_PAGE = "plugins";

/** The query that opens the plugin administration, relative to the shell. */
export const PLUGIN_ADMINISTRATION_ADDRESS = `?${new URLSearchParams({
	[PAGE_PARAMETER]: PLUGIN_ADMINISTRATION_PAGE,
})}`;

/** Whether the query of an address opens the plugin administration. */
export function isPluginAdministrationAddress(search: string): boolean {
	return (
		new URLSearchParams(search).get(PAGE_PARAMETER) ===
		PLUGIN_ADMINISTRATION_PAGE
	);
}

/** Reads the workspace and the workspace layout from the query of an address. */
export function readAddress(search: string): Address {
	const parameters = new URLSearchParams(search);
	return {
		workspace: parameters.get(WORKSPACE_PARAMETER),
		workspaceLayout: parameters.get(WORKSPACE_LAYOUT_PARAMETER),
	};
}

/** The query that opens a workspace layout, relative to the shell. */
export function workspaceLayoutAddress({
	workspace,
	workspaceLayout,
}: WorkspaceLayoutKey): string {
	const parameters = new URLSearchParams({
		[WORKSPACE_PARAMETER]: workspace,
		[WORKSPACE_LAYOUT_PARAMETER]: workspaceLayout,
	});
	return `?${parameters}`;
}

/** The address that names what the shell shows. */
export function addressShowing(
	current: URL,
	{ workspace, workspaceLayout }: ShownAddress,
): URL {
	const address = new URL(current);
	address.searchParams.set(WORKSPACE_PARAMETER, workspace);
	if (workspaceLayout === null)
		address.searchParams.delete(WORKSPACE_LAYOUT_PARAMETER);
	else address.searchParams.set(WORKSPACE_LAYOUT_PARAMETER, workspaceLayout);
	return address;
}
