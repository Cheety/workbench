import type { ShellWorkspace } from "@workbench/sdk/client";
import { z } from "zod";
import type { RealtimeChannels } from "./realtime-channels.ts";
import {
	callOperation,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";

const WORKSPACE_PAGE_SIZE = 100;

const WORKSPACE_LAYOUT_PAGE_SIZE = 100;

const NOT_FOUND_STATUS = 404;

const FORBIDDEN_STATUS = 403;

const workspaceSchema = z.object({ id: z.string(), name: z.string() });

const workspaceListSchema = z.object({
	workspaces: z.array(workspaceSchema),
});

const savedLayoutSchema = z.object({
	layoutPlugin: z.string(),
	regions: z.record(z.string(), z.unknown()),
});

const foundLayoutSchema = z.object({ layout: savedLayoutSchema.nullable() });

const workspaceLayoutSummarySchema = z.object({
	id: z.string(),
	name: z.string(),
	layoutPlugin: z.string(),
	publishedAt: z.string(),
});

const workspaceLayoutListSchema = z.object({
	workspaceLayouts: z.array(workspaceLayoutSummarySchema),
});

const openedWorkspaceLayoutSchema = workspaceLayoutSummarySchema.extend(
	savedLayoutSchema.shape,
);

export type Workspace = z.infer<typeof workspaceSchema>;

export type SavedLayout = z.infer<typeof savedLayoutSchema>;

export type WorkspaceLayoutSummary = z.infer<
	typeof workspaceLayoutSummarySchema
>;

export type OpenedWorkspaceLayout = z.infer<typeof openedWorkspaceLayoutSchema>;

/**
 * A workspace layout together with the workspace it is published in; every
 * operation on a workspace layout runs on that workspace.
 */
export type WorkspaceLayoutKey = {
	readonly workspace: string;
	readonly workspaceLayout: string;
};

export type WorkspaceLayoutPublication =
	| {
			readonly kind: "published";
			readonly workspaceLayout: WorkspaceLayoutSummary;
	  }
	| { readonly kind: "forbidden" };

function workspaceOperationPath(workspace: string, operation: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

export function shellWorkspaceOf(
	session: Session,
	workspace: string,
	channels: RealtimeChannels,
): ShellWorkspace {
	return {
		id: workspace,
		call: (operation, input) =>
			callOperation(
				session,
				workspaceOperationPath(workspace, operation),
				input,
			),
		subscribe: (channel, listener) =>
			channels.subscribe(workspace, channel, listener),
		enter: (object, initial, onPresence) =>
			channels.enter(workspace, object, initial, onPresence),
		openDocument: (object, onStatus) =>
			channels.openDocument(workspace, object, onStatus),
	};
}

function isRefusedWith(error: unknown, status: number): boolean {
	return error instanceof UnexpectedResponseError && error.status === status;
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

export async function listWorkspaceLayouts(
	session: Session,
	workspace: string,
): Promise<readonly WorkspaceLayoutSummary[]> {
	const output = await callOperation(
		session,
		workspaceOperationPath(workspace, "core.listWorkspaceLayouts"),
		{ limit: WORKSPACE_LAYOUT_PAGE_SIZE, cursor: null },
	);
	return workspaceLayoutListSchema.parse(output).workspaceLayouts;
}

/**
 * The workspace layout, or `null` when the instance answers 404: it does not
 * exist, belongs to another workspace, or the user is no member of the
 * workspace, which the instance does not tell apart.
 */
export async function findWorkspaceLayout(
	session: Session,
	{ workspace, workspaceLayout }: WorkspaceLayoutKey,
): Promise<OpenedWorkspaceLayout | null> {
	try {
		const output = await callOperation(
			session,
			workspaceOperationPath(workspace, "core.getWorkspaceLayout"),
			{ workspaceLayout },
		);
		return openedWorkspaceLayoutSchema.parse(output);
	} catch (error) {
		if (isRefusedWith(error, NOT_FOUND_STATUS)) return null;
		throw error;
	}
}

export async function adoptWorkspaceLayout(
	session: Session,
	{ workspace, workspaceLayout }: WorkspaceLayoutKey,
): Promise<void> {
	await callOperation(
		session,
		workspaceOperationPath(workspace, "core.adoptWorkspaceLayout"),
		{ workspaceLayout },
	);
}

/** Publishes the layout, or answers `forbidden` when the role lacks the right. */
export async function publishLayout(
	session: Session,
	workspace: string,
	name: string,
	layout: SavedLayout,
): Promise<WorkspaceLayoutPublication> {
	try {
		const output = await callOperation(
			session,
			workspaceOperationPath(workspace, "core.publishLayout"),
			{ name, ...layout },
		);
		return {
			kind: "published",
			workspaceLayout: workspaceLayoutSummarySchema.parse(output),
		};
	} catch (error) {
		if (isRefusedWith(error, FORBIDDEN_STATUS)) return { kind: "forbidden" };
		throw error;
	}
}
