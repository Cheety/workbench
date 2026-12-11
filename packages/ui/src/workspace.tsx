import type { ShellWorkspace } from "@workbench/sdk/client";
import { createContext, useContext } from "react";

const ShellWorkspaceContext = createContext<ShellWorkspace | null | undefined>(
	undefined,
);

/**
 * Supplies the `ShellWorkspace` (or `null` while none is shown) read by
 * `useShownWorkspace()`. Exported only from `@workbench/ui/shell` for the
 * shell; plugin client parts may import `@workbench/ui` alone.
 */
export const ShellWorkspaceProvider = ShellWorkspaceContext.Provider;

export class ViewOutsideShellError extends Error {
	constructor() {
		super("useShownWorkspace() was called outside of the shell");
		this.name = "ViewOutsideShellError";
	}
}

/**
 * The workspace the shell currently shows, or `null` while it shows none;
 * throws `ViewOutsideShellError` outside the shell.
 */
export function useShownWorkspace(): ShellWorkspace | null {
	const workspace = useContext(ShellWorkspaceContext);
	if (workspace === undefined) throw new ViewOutsideShellError();
	return workspace;
}
