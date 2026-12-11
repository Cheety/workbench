import type { Actor, OperationFailureKind } from "@workbench/sdk";
import type { CallingToken } from "./api-tokens.ts";
import type { ValidationIssue } from "./schema-validation.ts";

export type OperationCall = {
	readonly operation: string;
	readonly actor: Actor;
	readonly apiToken: CallingToken | null;
	readonly idempotencyKey: string | null;
	/** As the caller named it; no workspace has an ID that is no `WorkspaceId`. */
	readonly workspace: string | null;
	readonly input: unknown;
	readonly correlationId: string;
};

export type FailureKind = OperationFailureKind;

export type OperationFailure = {
	readonly code: string;
	readonly kind: FailureKind;
	readonly detail: string;
	readonly issues: readonly ValidationIssue[];
};

export type OperationResult =
	| { readonly ok: true; readonly output: unknown }
	| { readonly ok: false; readonly failure: OperationFailure };

export const WORKSPACE_NOT_FOUND: OperationFailure = {
	code: "workspace_not_found",
	kind: "not_found",
	detail: "the workspace does not exist",
	issues: [],
};
