import { isShortcut, type Shortcut, shortcut } from "@workbench/sdk";
import type { WorkspaceId } from "@workbench/sdk/client";
import { z } from "zod";
import {
	type CommandName,
	commandName,
	isCommandName,
} from "../command-name.ts";
import {
	callOperation,
	requestInstance,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";

const executableOperationsSchema = z.object({
	operations: z.array(z.object({ name: z.string() })),
});

export const personalShortcutsSchema = z.object({
	shortcuts: z.array(
		z.object({
			command: z.string().refine(isCommandName).transform(commandName),
			shortcut: z.string().refine(isShortcut).transform(shortcut).nullable(),
		}),
	),
});

const CONFLICT_STATUS = 409;

function workspacePath(workspace: WorkspaceId): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}`;
}

export async function listExecutableOperations(
	workspace: WorkspaceId,
): Promise<ReadonlySet<string>> {
	const path = `${workspacePath(workspace)}/operations`;
	const response = await requestInstance(path, { method: "GET" });
	if (!response.ok)
		throw new UnexpectedResponseError(path, response.status, null);
	return new Set(
		executableOperationsSchema
			.parse(await response.json())
			.operations.map(({ name }) => name),
	);
}

export async function callOnWorkspace(
	session: Session,
	workspace: WorkspaceId,
	operation: string,
	input: unknown,
): Promise<void> {
	await callOperation(
		session,
		`${workspacePath(workspace)}/operations/${operation}`,
		input,
	);
}

export async function listShortcuts(
	session: Session,
): Promise<ReadonlyMap<CommandName, Shortcut | null>> {
	const listed = personalShortcutsSchema.parse(
		await callOperation(session, "/api/operations/core.listShortcuts", {}),
	);
	return new Map(
		listed.shortcuts.map(({ command, shortcut }) => [command, shortcut]),
	);
}

export type ShortcutChangeAnswer = "changed" | "taken";

export type ShortcutChange =
	| {
			readonly kind: "own";
			readonly command: CommandName;
			readonly shortcut: Shortcut | null;
	  }
	| { readonly kind: "default"; readonly command: CommandName };

function callOf(session: Session, change: ShortcutChange): Promise<unknown> {
	switch (change.kind) {
		case "own":
			return callOperation(session, "/api/operations/core.setShortcut", {
				command: change.command,
				shortcut: change.shortcut,
			});
		case "default":
			return callOperation(session, "/api/operations/core.clearShortcut", {
				command: change.command,
			});
	}
}

export async function changeShortcut(
	session: Session,
	change: ShortcutChange,
): Promise<ShortcutChangeAnswer> {
	try {
		await callOf(session, change);
		return "changed";
	} catch (error) {
		if (
			error instanceof UnexpectedResponseError &&
			error.status === CONFLICT_STATUS
		)
			return "taken";
		throw error;
	}
}
