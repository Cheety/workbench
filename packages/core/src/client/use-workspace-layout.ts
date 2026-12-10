import { useEffect, useState } from "react";
import type { LayoutPlugin } from "./client-plugins.ts";
import type { Session } from "./session.ts";
import {
	addressShowing,
	readAddress,
	type ShownAddress,
} from "./shell-address.ts";
import {
	adoptWorkspaceLayout,
	findLayout,
	findWorkspaceLayout,
	listWorkspaceLayouts,
	listWorkspaces,
	publishLayout,
	saveLayout,
} from "./workspace-api.ts";
import {
	WorkspaceLayout,
	type WorkspaceLayoutState,
} from "./workspace-layout.ts";

function showInAddress(shown: ShownAddress): void {
	window.history.replaceState(
		null,
		"",
		addressShowing(new URL(window.location.href), shown),
	);
}

/**
 * Shows the workspace layout the address names and keeps the address naming
 * the workspace and the workspace layout shown; reports a layout that cannot
 * be loaded through `onFailed`. Reads its arguments once, on mount: the shell
 * mounts it anew for each session.
 */
export function useWorkspaceLayout(
	session: Session,
	layouts: readonly LayoutPlugin[],
	onFailed: (session: Session) => void,
): {
	readonly state: WorkspaceLayoutState;
	readonly workspaceLayout: WorkspaceLayout;
} {
	const [state, setState] = useState<WorkspaceLayoutState>({
		kind: "loading",
	});
	const [workspaceLayout] = useState(
		() =>
			new WorkspaceLayout({
				api: {
					listWorkspaces: () => listWorkspaces(session),
					findLayout: (workspace) => findLayout(session, workspace),
					saveLayout: (workspace, layout) =>
						saveLayout(session, workspace, layout),
					listWorkspaceLayouts: (workspace) =>
						listWorkspaceLayouts(session, workspace),
					findWorkspaceLayout: (key) => findWorkspaceLayout(session, key),
					adoptWorkspaceLayout: (key) => adoptWorkspaceLayout(session, key),
					publishLayout: (workspace, name, layout) =>
						publishLayout(session, workspace, name, layout),
				},
				layouts,
				onChange: (changed) => {
					setState(changed);
					if (changed.kind === "shown" && changed.workspace !== null)
						showInAddress({
							workspace: changed.workspace,
							workspaceLayout: changed.opened?.id ?? null,
						});
					if (changed.kind === "failed") onFailed(session);
				},
				reportError,
			}),
	);
	useEffect(
		() => workspaceLayout.start(readAddress(window.location.search)),
		[workspaceLayout],
	);
	return { state, workspaceLayout };
}
