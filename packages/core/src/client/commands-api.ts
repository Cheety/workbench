import { isShortcut, type Shortcut, shortcut } from "@workbench/sdk";
import { z } from "zod";
import {
	type CommandName,
	commandName,
	isCommandName,
} from "../command-name.ts";
import {
	callOperation,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";

const executableOperationsSchema = z.object({
	operations: z.array(z.object({ name: z.string() })),
});

const personalShortcutsSchema = z.object({
	shortcuts: z.array(
		z.object({
			command: z.string().refine(isCommandName).transform(commandName),
			shortcut: z.string().refine(isShortcut).transform(shortcut).nullable(),
		}),
	),
});

const CONFLICT_STATUS = 409;

function workspacePath(workspace: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}`;
}

/** The names of the operations the user may call on the workspace. */
export async function listExecutableOperations(
	workspace: string,
): Promise<ReadonlySet<string>> {
	const path = `${workspacePath(workspace)}/operations`;
	const response = await fetch(path);
	if (!response.ok) throw new UnexpectedResponseError(path, response.status);
	return new Set(
		executableOperationsSchema
			.parse(await response.json())
			.operations.map(({ name }) => name),
	);
}

/** Calls an operation on the workspace; throws `UnexpectedResponseError` unless it succeeds. */
export async function callOnWorkspace(
	session: Session,
	workspace: string,
	operation: string,
	input: unknown,
): Promise<void> {
	await callOperation(
		session,
		`${workspacePath(workspace)}/operations/${operation}`,
		input,
	);
}

/** The shortcuts the user chose, by command; `null` for a command they took the shortcut from. */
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

/** How the instance answered a change: `taken` (409) when another command of the user has the shortcut. */
export type ShortcutChangeAnswer = "changed" | "taken";

/** A change of the shortcut of a command: one of the user's own, which may be none, or back to the default. */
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

/** Changes a shortcut; throws `UnexpectedResponseError` for an answer it cannot name. */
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
