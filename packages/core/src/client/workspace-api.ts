import { z } from "zod";
import { callOperation, type Session } from "./session.ts";

const WORKSPACE_PAGE_SIZE = 100;

const workspaceListSchema = z.object({
	workspaces: z.array(z.object({ id: z.string(), name: z.string() })),
});

const savedLayoutSchema = z.object({
	layoutPlugin: z.string(),
	regions: z.record(z.string(), z.unknown()),
});

const foundLayoutSchema = z.object({ layout: savedLayoutSchema.nullable() });

export type Workspace = {
	readonly id: string;
	readonly name: string;
};

export type SavedLayout = z.infer<typeof savedLayoutSchema>;

function workspaceOperationPath(workspace: string, operation: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

export async function listWorkspaces(
	session: Session,
): Promise<readonly Workspace[]> {
	const output = await callOperation(
		session,
		"/api/operations/core.listWorkspaces",
		{ limit: WORKSPACE_PAGE_SIZE, cursor: null },
	);
	return workspaceListSchema.parse(output).workspaces;
}

export async function findLayout(
	session: Session,
	workspace: string,
): Promise<SavedLayout | null> {
	const output = await callOperation(
		session,
		workspaceOperationPath(workspace, "core.findLayout"),
		{},
	);
	return foundLayoutSchema.parse(output).layout;
}

export async function saveLayout(
	session: Session,
	workspace: string,
	layout: SavedLayout,
): Promise<void> {
	await callOperation(
		session,
		workspaceOperationPath(workspace, "core.saveLayout"),
		layout,
	);
}
