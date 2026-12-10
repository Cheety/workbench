import {
	type Actor,
	OperationError,
	type OperationTarget,
} from "@workbench/sdk";
import type { AccessDenialReason, DenialReason } from "./audit.ts";
import { describeThrown } from "./failure-reason.ts";
import {
	IDEMPOTENCY_KEY_RULE,
	IdempotencyKeyReusedError,
} from "./idempotency-keys.ts";
import type { Logger } from "./logger.ts";
import type { OperationFailure, OperationResult } from "./operation-call.ts";
import {
	type ExecutionDenial,
	type InstanceOperation,
	problemCodeOf,
	type RegisteredOperation,
	type WorkspaceOperation,
} from "./operation-registry.ts";
import { quote } from "./quote.ts";
import type { ValidationIssue } from "./schema-validation.ts";
import { WORKSPACE_NOT_FOUND } from "./workspace-not-found.ts";

export function unknownOperation(name: string): OperationFailure {
	return {
		code: "unknown_operation",
		kind: "not_found",
		detail: `no operation is named ${quote(name)}`,
		issues: [],
	};
}

const INTERNAL_ERROR: OperationFailure = {
	code: "internal_error",
	kind: "internal",
	detail: "the operation failed for an internal reason",
	issues: [],
};

export const INVALID_IDEMPOTENCY_KEY: OperationFailure = {
	code: "invalid_idempotency_key",
	kind: "invalid_input",
	detail: `the idempotency key must consist of ${IDEMPOTENCY_KEY_RULE}`,
	issues: [],
};

const IDEMPOTENCY_KEY_REUSED: OperationFailure = {
	code: "idempotency_key_reused",
	kind: "rejected",
	detail:
		"the idempotency key was already used with another operation, workspace or input",
	issues: [],
};

export const WORKSPACE_REQUIRED: OperationFailure = {
	code: "workspace_required",
	kind: "invalid_input",
	detail: "the operation runs on a workspace, but the call names none",
	issues: [],
};

export const WORKSPACE_NOT_EXPECTED: OperationFailure = {
	code: "workspace_not_expected",
	kind: "invalid_input",
	detail: "the operation runs on the instance, but the call names a workspace",
	issues: [],
};

const NOT_INSTANCE_ADMIN: OperationFailure = {
	code: "not_instance_admin",
	kind: "forbidden",
	detail: "only an instance admin may call the operation",
	issues: [],
};

const MISSING_RIGHT: OperationFailure = {
	code: "missing_right",
	kind: "forbidden",
	detail:
		"the role of the actor in the workspace does not grant the right of the operation",
	issues: [],
};

export const OBJECT_NOT_FOUND: OperationFailure = {
	code: "object_not_found",
	kind: "not_found",
	detail: "the object does not exist",
	issues: [],
};

const NOT_OBJECT_HOLDER: OperationFailure = {
	code: "not_object_holder",
	kind: "forbidden",
	detail: "the object belongs to another actor",
	issues: [],
};

const OPERATION_OUTSIDE_TOKEN_SCOPE: OperationFailure = {
	code: "operation_outside_token_scope",
	kind: "forbidden",
	detail: "the API token of the call does not include the operation",
	issues: [],
};

const INSTANCE_OUTSIDE_TOKEN_SCOPE: OperationFailure = {
	code: "instance_outside_token_scope",
	kind: "forbidden",
	detail:
		"the API token of the call is limited to workspaces and cannot call an operation on the instance",
	issues: [],
};

const DEACTIVATED_SERVICE_ACCOUNT: OperationFailure = {
	code: "deactivated_service_account",
	kind: "forbidden",
	detail: "the service account is deactivated and no longer acts",
	issues: [],
};

const DEACTIVATED_USER: OperationFailure = {
	code: "deactivated_user",
	kind: "forbidden",
	detail: "the user is deactivated and no longer acts",
	issues: [],
};

const INSTANCE_ADMIN_SERVICE_ACCOUNT: OperationFailure = {
	code: "core.instance_admin_service_account",
	kind: "rejected",
	detail:
		"a service account that is an instance admin is not managed through this operation; it creates and revokes its own tokens with core.createApiToken and core.revokeApiToken",
	issues: [],
};

const INSTANCE_ADMIN_USER: OperationFailure = {
	code: "core.instance_admin_user",
	kind: "rejected",
	detail:
		"a user that is an instance admin is not deactivated or deleted; the operator removes it from INSTANCE_ADMIN_USERS first",
	issues: [],
};

const TOKEN_SCOPE_EXCEEDED = "core.token_scope_exceeded";

type DeniedExecution = {
	readonly reason: DenialReason;
	readonly failure: OperationFailure;
};

const EXECUTION_DENIALS: Record<ExecutionDenial, DeniedExecution> = {
	instance_admin_service_account: {
		reason: "instance_admin_service_account",
		failure: INSTANCE_ADMIN_SERVICE_ACCOUNT,
	},
	instance_admin_user: {
		reason: "instance_admin_user",
		failure: INSTANCE_ADMIN_USER,
	},
	operations_outside_calling_token: {
		reason: "token_scope_exceeded",
		failure: {
			code: TOKEN_SCOPE_EXCEEDED,
			kind: "rejected",
			detail:
				"a token cannot create a token for operations outside its own scope",
			issues: [],
		},
	},
	expiry_after_calling_token: {
		reason: "token_scope_exceeded",
		failure: {
			code: TOKEN_SCOPE_EXCEEDED,
			kind: "rejected",
			detail: "a token cannot create a token that expires after itself",
			issues: [],
		},
	},
};

export const DENIALS: Record<AccessDenialReason, OperationFailure> = {
	workspace_not_found: WORKSPACE_NOT_FOUND,
	missing_right: MISSING_RIGHT,
	object_not_found: OBJECT_NOT_FOUND,
	not_object_holder: NOT_OBJECT_HOLDER,
	not_instance_admin: NOT_INSTANCE_ADMIN,
	operation_outside_token_scope: OPERATION_OUTSIDE_TOKEN_SCOPE,
	workspace_outside_token_scope: WORKSPACE_NOT_FOUND,
	instance_outside_token_scope: INSTANCE_OUTSIDE_TOKEN_SCOPE,
	deactivated_service_account: DEACTIVATED_SERVICE_ACCOUNT,
	deactivated_user: DEACTIVATED_USER,
};

const INSTANCE_DENIALS: Record<
	InstanceOperation["grant"]["by"],
	readonly AccessDenialReason[]
> = {
	instance_admin: ["not_instance_admin"],
	every_actor: [],
};

const WORKSPACE_DENIALS: Record<
	WorkspaceOperation["grant"]["by"],
	readonly AccessDenialReason[]
> = {
	role: ["workspace_not_found", "missing_right"],
	instance_admin: ["workspace_not_found", "not_instance_admin"],
};

const OBJECT_DENIALS: Record<OperationTarget, readonly AccessDenialReason[]> = {
	workspace: [],
	object: ["object_not_found", "not_object_holder"],
};

function accessDenialReasonsOf(
	operation: RegisteredOperation,
): readonly AccessDenialReason[] {
	switch (operation.scope) {
		case "instance":
			return [
				...INSTANCE_DENIALS[operation.grant.by],
				"instance_outside_token_scope",
			];
		case "workspace":
			return [
				...WORKSPACE_DENIALS[operation.grant.by],
				"workspace_outside_token_scope",
			];
	}
}

function objectDenialReasonsOf(
	operation: RegisteredOperation,
): readonly AccessDenialReason[] {
	switch (operation.scope) {
		case "instance":
			return [];
		case "workspace":
			return OBJECT_DENIALS[operation.target];
	}
}

function denialReasonsOf(
	operation: RegisteredOperation,
): readonly AccessDenialReason[] {
	return [
		...accessDenialReasonsOf(operation),
		"operation_outside_token_scope",
		...objectDenialReasonsOf(operation),
	];
}

export function denialsOf(
	operation: RegisteredOperation,
): readonly OperationFailure[] {
	const byCode = new Map(
		denialReasonsOf(operation).map((reason) => [
			DENIALS[reason].code,
			DENIALS[reason],
		]),
	);
	return [...byCode.values()];
}

export type AuditedDenial = {
	readonly reason: DenialReason;
	readonly member: Actor | null;
};

export class CallFailedError extends Error {
	readonly failure: OperationFailure;
	readonly denial: AuditedDenial | null;

	constructor(failure: OperationFailure, denial: AuditedDenial | null) {
		super(failure.detail);
		this.name = "CallFailedError";
		this.failure = failure;
		this.denial = denial;
	}
}

export function failedCall(failure: OperationFailure): CallFailedError {
	return new CallFailedError(failure, null);
}

export function deniedCall(reason: AccessDenialReason): CallFailedError {
	return new CallFailedError(DENIALS[reason], { reason, member: null });
}

export function deniedExecution(
	denial: ExecutionDenial,
	member: Actor | null,
): CallFailedError {
	const { failure, reason } = EXECUTION_DENIALS[denial];
	return new CallFailedError(failure, { reason, member });
}

function invalidInput(issues: readonly ValidationIssue[]): OperationFailure {
	return {
		code: "invalid_input",
		kind: "invalid_input",
		detail: "the input does not match the input schema of the operation",
		issues,
	};
}

export async function validInputOf(
	operation: RegisteredOperation,
	value: unknown,
): Promise<unknown> {
	const input = await operation.validateInput(value);
	if (!input.valid) throw failedCall(invalidInput(input.issues));
	return input.value;
}

class InvalidOutputError extends Error {
	readonly issues: readonly ValidationIssue[];

	constructor(issues: readonly ValidationIssue[]) {
		super("the output does not match the output schema of the operation");
		this.name = "InvalidOutputError";
		this.issues = issues;
	}
}

export class ObjectAccessUncheckedError extends Error {
	constructor(operation: string) {
		super(
			`the operation ${quote(operation)} targets an object but never asked ctx.auth for access`,
		);
		this.name = "ObjectAccessUncheckedError";
	}
}

class ExecuteThrewError extends Error {
	constructor(message: string, options: { readonly cause: unknown }) {
		super(message, options);
		this.name = "ExecuteThrewError";
	}
}

export async function executedBy(
	run: () => Promise<unknown>,
): Promise<unknown> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof OperationError || error instanceof CallFailedError)
			throw error;
		throw new ExecuteThrewError("the execute function of the operation threw", {
			cause: error,
		});
	}
}

export async function validOutputOf(
	operation: RegisteredOperation,
	executed: unknown,
): Promise<unknown> {
	const output = await operation.validateOutput(executed);
	if (!output.valid) throw new InvalidOutputError(output.issues);
	return output.value;
}

export function logAndMapFailure(
	error: unknown,
	logger: Logger,
	operation: Pick<RegisteredOperation, "owner" | "declaredErrors">,
): OperationFailure {
	if (error instanceof CallFailedError) return error.failure;
	if (error instanceof IdempotencyKeyReusedError) return IDEMPOTENCY_KEY_REUSED;
	if (error instanceof OperationError) {
		const code = problemCodeOf(operation.owner, error.code);
		if (!isDeclaredBy(operation, error))
			logger.warn("operation answered an undeclared error", {
				code,
				kind: error.kind,
			});
		return { code, kind: error.kind, detail: error.message, issues: [] };
	}
	if (error instanceof InvalidOutputError)
		logger.error("operation failed", {
			reason: "invalid_output",
			issues: error.issues,
		});
	else if (error instanceof ObjectAccessUncheckedError)
		logger.error("operation failed", { reason: "object_access_unchecked" });
	else if (error instanceof ExecuteThrewError)
		logger.error("operation failed", {
			reason: "execute_threw",
			error: describeThrown(error.cause),
		});
	else
		logger.error("operation failed", {
			reason: "pipeline_failed",
			error: describeThrown(error),
		});
	return INTERNAL_ERROR;
}

function isDeclaredBy(
	{ declaredErrors }: Pick<RegisteredOperation, "declaredErrors">,
	error: OperationError,
): boolean {
	return (
		declaredErrors === null ||
		declaredErrors.get(error.code)?.kind === error.kind
	);
}

export function failed(failure: OperationFailure): OperationResult {
	return { ok: false, failure };
}
