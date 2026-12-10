import {
	type Actor,
	isWorkspaceId,
	type OperationAuth,
	type OperationKind,
	type OperationTarget,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL, TransactionSQL } from "bun";
import { isSameActor } from "./actor.ts";
import {
	type CallingToken,
	type TokenScope,
	UNLIMITED_TOKEN_SCOPE,
} from "./api-tokens.ts";
import type { AccessDenialReason, NewAuditEntry } from "./audit.ts";
import { findMembership, type MembershipLock } from "./memberships.ts";
import { type AuditEntrySources, newAuditEntryOf } from "./operation-audit.ts";
import type { OperationCall, OperationFailure } from "./operation-call.ts";
import {
	CallFailedError,
	DENIALS,
	deniedCall,
	failedCall,
	OBJECT_NOT_FOUND,
	unknownOperation,
	WORKSPACE_NOT_EXPECTED,
	WORKSPACE_REQUIRED,
} from "./operation-failures.ts";
import type {
	Reauthorization,
	ReauthorizationResult,
} from "./operation-invoker.ts";
import type {
	InstanceOperation,
	OperationRegistry,
	RegisteredOperation,
	WorkspaceOperation,
} from "./operation-registry.ts";
import type { RoleName } from "./role-name.ts";
import { customRoleGrants, customRoleRights, isStartRole } from "./roles.ts";
import { isDeactivatedOrMissingServiceAccount } from "./service-accounts.ts";
import { isDeactivatedOrMissingUser } from "./users.ts";
import { WORKSPACE_NOT_FOUND } from "./workspace-not-found.ts";

export type ScopedCall =
	| {
			readonly scope: "workspace";
			readonly operation: WorkspaceOperation;
			readonly workspace: WorkspaceId;
	  }
	| { readonly scope: "instance"; readonly operation: InstanceOperation };

export type ScopedCallOf =
	| {
			readonly ok: true;
			readonly call: ScopedCall;
			readonly workspace: WorkspaceId | null;
	  }
	| { readonly ok: false; readonly failure: OperationFailure };

export function scopedCallOf(
	operation: RegisteredOperation,
	workspace: string | null,
): ScopedCallOf {
	switch (operation.scope) {
		case "workspace":
			if (workspace === null) return { ok: false, failure: WORKSPACE_REQUIRED };
			if (!isWorkspaceId(workspace))
				return { ok: false, failure: WORKSPACE_NOT_FOUND };
			return {
				ok: true,
				call: { scope: "workspace", operation, workspace },
				workspace,
			};
		case "instance":
			return workspace === null
				? { ok: true, call: { scope: "instance", operation }, workspace }
				: { ok: false, failure: WORKSPACE_NOT_EXPECTED };
	}
}

export type ReauthorizationSources = {
	readonly registry: OperationRegistry;
	readonly isInstanceAdmin: (actor: Actor) => boolean;
} & AuditEntrySources;

export type Reauthorizing = {
	readonly options: ReauthorizationSources;
	readonly recordDenial: (entry: NewAuditEntry) => void;
};

export async function authorizeAgain(
	transaction: TransactionSQL,
	{ operation: name, actor, workspace }: Reauthorization,
	{ options, recordDenial }: Reauthorizing,
): Promise<ReauthorizationResult> {
	const operation = options.registry.find(name);
	if (operation === undefined)
		return { ok: false, failure: unknownOperation(name) };
	const scoped = scopedCallOf(operation, workspace);
	if (!scoped.ok) return scoped;
	try {
		await requireActiveActor(transaction, actor);
		await authorize(
			transaction,
			{ actor, apiToken: null },
			scoped.call,
			options.isInstanceAdmin,
		);
		return { ok: true };
	} catch (error) {
		if (!(error instanceof CallFailedError)) throw error;
		if (error.denial !== null)
			recordDenial(
				newAuditEntryOf(
					{ actor, apiToken: null, workspace },
					operation,
					options,
					{ result: "denied", ...error.denial },
				),
			);
		return { ok: false, failure: error.failure };
	}
}

const DEACTIVATION = {
	user: {
		reason: "deactivated_user",
		isDeactivated: isDeactivatedOrMissingUser,
	},
	service_account: {
		reason: "deactivated_service_account",
		isDeactivated: isDeactivatedOrMissingServiceAccount,
	},
} as const;

async function requireActiveActor(
	transaction: TransactionSQL,
	actor: Actor,
): Promise<void> {
	const { reason, isDeactivated } = DEACTIVATION[actor.kind];
	if (await isDeactivated(transaction, actor.id)) throw deniedCall(reason);
}

const MEMBERSHIP_LOCK: Record<OperationKind, MembershipLock> = {
	query: "none",
	mutation: "share",
};

type TokenBoundActor = {
	readonly actor: Actor;
	readonly scope: TokenScope;
};

function tokenBoundActorOf(
	call: Pick<OperationCall, "actor" | "apiToken">,
): TokenBoundActor {
	return {
		actor: call.actor,
		scope: call.apiToken?.scope ?? UNLIMITED_TOKEN_SCOPE,
	};
}

async function authorize(
	transaction: SQL,
	call: Pick<OperationCall, "actor" | "apiToken">,
	scoped: ScopedCall,
	isInstanceAdmin: (actor: Actor) => boolean,
): Promise<void> {
	switch (scoped.scope) {
		case "instance":
			return authorizeOnInstance(call, scoped.operation, isInstanceAdmin);
		case "workspace":
			return authorizeOnWorkspace(transaction, call, scoped, isInstanceAdmin);
	}
}

function requireOperationInScope(
	scope: TokenScope,
	operation: RegisteredOperation,
): void {
	if (!scope.operations.includes(operation.name))
		throw deniedCall("operation_outside_token_scope");
}

export function authorizeOnInstance(
	call: Pick<OperationCall, "actor" | "apiToken">,
	operation: InstanceOperation,
	isInstanceAdmin: (actor: Actor) => boolean,
): void {
	const { actor, scope } = tokenBoundActorOf(call);
	if (!scope.workspaces.isUnlimited())
		throw deniedCall("instance_outside_token_scope");
	requireOperationInScope(scope, operation);
	switch (operation.grant.by) {
		case "every_actor":
			return;
		case "instance_admin":
			if (!isInstanceAdmin(actor)) throw deniedCall("not_instance_admin");
	}
}

export async function authorizeOnWorkspace(
	transaction: SQL,
	call: Pick<OperationCall, "actor" | "apiToken">,
	{
		operation,
		workspace,
	}: {
		readonly operation: WorkspaceOperation;
		readonly workspace: WorkspaceId;
	},
	isInstanceAdmin: (actor: Actor) => boolean,
): Promise<void> {
	const boundActor = tokenBoundActorOf(call);
	const membership = await findMembership(
		transaction,
		workspace,
		boundActor.actor,
		MEMBERSHIP_LOCK[operation.kind],
	);
	if (membership.kind === "no_workspace") throw failedCall(WORKSPACE_NOT_FOUND);
	const decision = decideOnWorkspace(
		boundActor,
		{ operation, workspace, membership },
		isInstanceAdmin,
	);
	switch (decision.kind) {
		case "granted":
			return;
		case "denied":
			throw deniedCall(decision.reason);
		case "role_decides":
			if (
				!(await roleGrants(transaction, decision.role, {
					right: operation.right,
					grantedTo: decision.grantedTo,
				}))
			)
				throw deniedCall("missing_right");
	}
}

type WorkspaceDecision =
	| { readonly kind: "granted" }
	| { readonly kind: "denied"; readonly reason: AccessDenialReason }
	| {
			readonly kind: "role_decides";
			readonly role: RoleName;
			readonly grantedTo: ReadonlySet<string>;
	  };

type ActorMembership =
	| { readonly kind: "member"; readonly role: RoleName }
	| { readonly kind: "not_member" };

function decideOnWorkspace(
	{ actor, scope }: TokenBoundActor,
	{
		operation,
		workspace,
		membership,
	}: {
		readonly operation: WorkspaceOperation;
		readonly workspace: WorkspaceId;
		readonly membership: ActorMembership;
	},
	isInstanceAdmin: (actor: Actor) => boolean,
): WorkspaceDecision {
	if (!scope.workspaces.includes(workspace))
		return { kind: "denied", reason: "workspace_outside_token_scope" };
	const inScope = scope.operations.includes(operation.name);
	const { grant } = operation;
	switch (grant.by) {
		case "instance_admin":
			if (!isInstanceAdmin(actor))
				return {
					kind: "denied",
					reason:
						membership.kind === "member"
							? "not_instance_admin"
							: "workspace_not_found",
				};
			return inScope
				? { kind: "granted" }
				: { kind: "denied", reason: "operation_outside_token_scope" };
		case "role":
			if (membership.kind === "not_member")
				return { kind: "denied", reason: "workspace_not_found" };
			if (!inScope)
				return { kind: "denied", reason: "operation_outside_token_scope" };
			return {
				kind: "role_decides",
				role: membership.role,
				grantedTo: grant.grantedTo,
			};
	}
}

async function roleGrants(
	transaction: SQL,
	role: RoleName,
	{
		right,
		grantedTo,
	}: { readonly right: string; readonly grantedTo: ReadonlySet<string> },
): Promise<boolean> {
	if (isStartRole(role)) return grantedTo.has(role);
	return customRoleGrants(transaction, role, right);
}

export type ExecutableOperationsRequest = {
	readonly actor: Actor;
	readonly apiToken: CallingToken | null;
	readonly workspace: WorkspaceId;
};

export type ExecutableOperationsResult =
	| {
			readonly ok: true;
			readonly operations: readonly WorkspaceOperation[];
	  }
	| { readonly ok: false; readonly failure: OperationFailure };

export type ExecutableOperationsSources = {
	readonly sql: SQL;
	readonly registry: OperationRegistry;
	readonly isInstanceAdmin: (actor: Actor) => boolean;
};

export async function listExecutableOperations(
	request: ExecutableOperationsRequest,
	options: ExecutableOperationsSources,
): Promise<ExecutableOperationsResult> {
	const boundActor = tokenBoundActorOf(request);
	return options.sql.begin("read only", async (transaction) => {
		const membership = await findMembership(
			transaction,
			request.workspace,
			request.actor,
			"none",
		);
		if (membership.kind === "no_workspace")
			return { ok: false, failure: WORKSPACE_NOT_FOUND };
		const rightsOfRole = await rightsGrantedBy(transaction, membership);
		const executable: WorkspaceOperation[] = [];
		let isWorkspaceHidden = false;
		for (const operation of options.registry.list()) {
			if (operation.scope !== "workspace") continue;
			const decision = decideOnWorkspace(
				boundActor,
				{ operation, workspace: request.workspace, membership },
				options.isInstanceAdmin,
			);
			switch (decision.kind) {
				case "granted":
					executable.push(operation);
					break;
				case "denied":
					if (DENIALS[decision.reason] === WORKSPACE_NOT_FOUND)
						isWorkspaceHidden = true;
					break;
				case "role_decides":
					if (rightsOfRole(decision.role, operation.right, decision.grantedTo))
						executable.push(operation);
			}
		}
		if (executable.length === 0 && isWorkspaceHidden)
			return { ok: false, failure: WORKSPACE_NOT_FOUND };
		return { ok: true, operations: executable };
	});
}

type RightsOfRole = (
	role: RoleName,
	right: string,
	grantedTo: ReadonlySet<string>,
) => boolean;

async function rightsGrantedBy(
	transaction: SQL,
	membership: ActorMembership,
): Promise<RightsOfRole> {
	if (membership.kind === "not_member" || isStartRole(membership.role))
		return (role, _right, grantedTo) => grantedTo.has(role);
	const rights = await customRoleRights(transaction, membership.role);
	return (_role, right) => rights.has(right);
}

export type CallAccess = {
	readonly auth: OperationAuth;
	throwRecordedDenial(): void;
	hasBeenChecked(): boolean;
};

export const REQUIRES_ACCESS_CHECK: Record<OperationTarget, boolean> = {
	object: true,
	workspace: false,
};

export function accessOf(workspace: WorkspaceId, actor: Actor): CallAccess {
	let recordedDenial: CallFailedError | undefined;
	let hasBeenChecked = false;
	const recordDenial = (reason: AccessDenialReason): CallFailedError => {
		recordedDenial ??= deniedCall(reason);
		return recordedDenial;
	};
	return {
		auth: {
			requireAccess: (object) => {
				hasBeenChecked = true;
				if (object === undefined) throw failedCall(OBJECT_NOT_FOUND);
				if (object.workspace !== workspace)
					throw recordDenial("object_not_found");
				if (object.holder !== null && !isSameActor(object.holder, actor))
					throw recordDenial("not_object_holder");
				return object;
			},
		},
		throwRecordedDenial: () => {
			if (recordedDenial !== undefined) throw recordedDenial;
		},
		hasBeenChecked: () => hasBeenChecked,
	};
}
