import type { ShellWorkspace } from "@workbench/sdk/client";
import { createContext, useContext } from "react";

const ShellWorkspaceContext = createContext<ShellWorkspace | null | undefined>(
	undefined,
);

export const ShellWorkspaceProvider = ShellWorkspaceContext.Provider;

export class ViewOutsideShellError extends Error {
	constructor() {
		super("useShownWorkspace() was called outside of the shell");
		this.name = "ViewOutsideShellError";
	}
}

export function useShownWorkspace(): ShellWorkspace | null {
	const workspace = useContext(ShellWorkspaceContext);
	if (workspace === undefined) throw new ViewOutsideShellError();
	return workspace;
}
