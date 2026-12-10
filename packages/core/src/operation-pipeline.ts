import {
	type Actor,
	isWorkspaceId,
	type OperationAuth,
	type OperationContext,
	OperationError,
	type OperationFailureKind,
	type OperationKind,
	type OperationTarget,
	type WorkspaceId,
} from "@workbench/sdk";
import type { SQL, TransactionSQL } from "bun";
import { z } from "zod";
import { isSameActor } from "./actor.ts";
import {
	type CallingToken,
	type TokenScope,
	UNLIMITED_TOKEN_SCOPE,
} from "./api-tokens.ts";
import {
	type AccessDenialReason,
	type AuditOutcome,
	type DenialReason,
	type NewAuditEntry,
	recordAuditEntry,
} from "./audit.ts";
import { binaryStarterOf } from "./binaries.ts";
import { collabOf } from "./collab-documents.ts";
import type { Secret } from "./config.ts";
import type { ContributionRegistry } from "./contribution-registry.ts";
import { recordEventInWorkspaces } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import { describeThrown } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import {
	findStoredAnswer,
	IDEMPOTENCY_KEY_RULE,
	type IdempotencyKey,
	IdempotencyKeyReusedError,
	type IdempotentCall,
	parseIdempotencyKey,
	runIdempotently,
} from "./idempotency-keys.ts";
import { enqueueJob } from "./job-queue.ts";
import type { JobRegistry } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import { findMembership, type MembershipLock } from "./memberships.ts";
import { objectRegisterOf } from "./object-register.ts";
import {
	type ExecutionDenial,
	type InstanceContext,
	type InstanceOperation,
	type OperationRegistry,
	problemCodeOf,
	type RegisteredOperation,
	type WorkspaceOperation,
} from "./operation-registry.ts";
import { ownerName, schemaOf } from "./owner.ts";
import { quote } from "./quote.ts";
import { type PresenceLookup, realtimeOf } from "./realtime.ts";
import type { RoleName } from "./role-name.ts";
import { customRoleGrants, customRoleRights, isStartRole } from "./roles.ts";
import type { ValidationIssue } from "./schema-validation.ts";
import { secretFinderOf } from "./secrets.ts";
import type { SecretsKey } from "./secrets-key.ts";
import { isDeactivatedOrMissingServiceAccount } from "./service-accounts.ts";
import type { ServiceRegistry } from "./service-registry.ts";
import { settingReaderOf } from "./setting-operations.ts";
import type { SettingLookup } from "./settings.ts";
import type { SourcesClient } from "./sources-client.ts";
import { statementsIn } from "./transaction-statements.ts";
import { isDeactivatedOrMissingUser } from "./users.ts";
import { WORKSPACE_NOT_FOUND } from "./workspace-not-found.ts";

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

type CallInScope = OperationCall & { readonly workspace: WorkspaceId | null };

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

export type OperationPipelineOptions = {
	readonly sql: SQL;
	readonly registry: OperationRegistry;
	readonly settings: SettingLookup;
	readonly services: ServiceRegistry;
	readonly contributions: ContributionRegistry;
	readonly events: EventRegistry;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly newAuditEntryId: () => string;
	readonly newEventId: () => string;
	readonly eventsCommitted: () => void;
	readonly jobs: JobRegistry;
	readonly newJobId: () => string;
	readonly jobsCommitted: () => void;
	readonly restartRequested: () => void;
	readonly random: () => number;
	readonly newApiToken: () => Secret;
	readonly newInvitationToken: () => Secret;
	readonly secretsKey: SecretsKey;
	readonly sources: SourcesClient;
	readonly execTimer: SetTimer;
	readonly isInstanceAdmin: (actor: Actor) => boolean;
	readonly presenceIn: PresenceLookup;
	readonly logger: Logger;
};

export type Reauthorization = {
	readonly operation: string;
	readonly actor: Actor;
	readonly workspace: WorkspaceId;
};

export type ReauthorizationResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly failure: OperationFailure };

export type NestedCalls = {
	invokeWithin(
		transaction: TransactionSQL,
		call: OperationCall,
	): Promise<OperationResult>;
	authorizeWithin(
		transaction: TransactionSQL,
		reauthorization: Reauthorization,
	): Promise<ReauthorizationResult>;
	recordDenials(): Promise<void>;
	committed(): void;
};

export type OperationPipeline = {
	invoke(call: OperationCall): Promise<OperationResult>;
	listExecutableOperations(
		request: ExecutableOperationsRequest,
	): Promise<ExecutableOperationsResult>;
	nestedCalls(): NestedCalls;
};

function unknownOperation(name: string): OperationFailure {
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

const WORKSPACE_REQUIRED: OperationFailure = {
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

const OBJECT_NOT_FOUND: OperationFailure = {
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

const DENIALS: Record<AccessDenialReason, OperationFailure> = {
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

type AuditedDenial = {
	readonly reason: DenialReason;
	readonly member: Actor | null;
};

class CallFailedError extends Error {
	readonly failure: OperationFailure;
	readonly denial: AuditedDenial | null;

	constructor(failure: OperationFailure, denial: AuditedDenial | null) {
		super(failure.detail);
		this.name = "CallFailedError";
		this.failure = failure;
		this.denial = denial;
	}
}

function failedCall(failure: OperationFailure): CallFailedError {
	return new CallFailedError(failure, null);
}

function deniedCall(reason: AccessDenialReason): CallFailedError {
	return new CallFailedError(DENIALS[reason], { reason, member: null });
}

function deniedExecution(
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

class InvalidOutputError extends Error {
	readonly issues: readonly ValidationIssue[];

	constructor(issues: readonly ValidationIssue[]) {
		super("the output does not match the output schema of the operation");
		this.name = "InvalidOutputError";
		this.issues = issues;
	}
}

class EventPublishedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} published an event; only a mutation publishes events`,
		);
		this.name = "EventPublishedByQueryError";
	}
}

class JobEnqueuedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} enqueued a job; only a mutation enqueues jobs`,
		);
		this.name = "JobEnqueuedByQueryError";
	}
}

class ObjectAccessUncheckedError extends Error {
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

export function createOperationPipeline(
	options: OperationPipelineOptions,
): OperationPipeline {
	const recordNow = async (entry: NewAuditEntry): Promise<void> => {
		await options.sql.begin((transaction) =>
			recordAuditEntry(transaction, entry),
		);
	};
	return {
		invoke: (call) =>
			invoke(call, options, {
				begin: inOwnTransaction(options.sql),
				recordDenial: recordNow,
				restartRequested: options.restartRequested,
			}),
		listExecutableOperations: (request) =>
			listExecutableOperations(request, options),
		nestedCalls: () => {
			const denials: NewAuditEntry[] = [];
			let isRestartRequested = false;
			return {
				invokeWithin: (transaction, call) =>
					invoke(call, options, {
						begin: inSavepointOf(transaction),
						recordDenial: async (entry) => {
							denials.push(entry);
						},
						restartRequested: () => {
							isRestartRequested = true;
						},
					}),
				authorizeWithin: (transaction, reauthorization) =>
					authorizeAgain(transaction, reauthorization, {
						options,
						recordDenial: (entry) => denials.push(entry),
					}),
				recordDenials: async () => {
					const pending = denials.splice(0);
					if (pending.length === 0) return;
					await options.sql.begin(async (transaction) => {
						for (const entry of pending)
							await recordAuditEntry(transaction, entry);
					});
				},
				committed: () => {
					if (!isRestartRequested) return;
					isRestartRequested = false;
					options.restartRequested();
				},
			};
		},
	};
}

type Reauthorizing = {
	readonly options: Pick<
		OperationPipelineOptions,
		"registry" | "isInstanceAdmin" | "now" | "newAuditEntryId"
	>;
	readonly recordDenial: (entry: NewAuditEntry) => void;
};

async function authorizeAgain(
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
		const deactivation = await deactivationOf(transaction, actor);
		if (deactivation !== null) throw deniedCall(deactivation);
		await authorize(
			transaction,
			{ actor, scope: UNLIMITED_TOKEN_SCOPE },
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

async function deactivationOf(
	transaction: TransactionSQL,
	actor: Actor,
): Promise<"deactivated_service_account" | "deactivated_user" | null> {
	switch (actor.kind) {
		case "user":
			return (await isDeactivatedOrMissingUser(transaction, actor.id))
				? "deactivated_user"
				: null;
		case "service_account":
			return (await isDeactivatedOrMissingServiceAccount(transaction, actor.id))
				? "deactivated_service_account"
				: null;
	}
}

type CallSetting = {
	readonly begin: BeginCall;
	recordDenial(entry: NewAuditEntry): Promise<void>;
	restartRequested(): void;
};

type ScopedCall =
	| {
			readonly scope: "workspace";
			readonly operation: WorkspaceOperation;
			readonly workspace: WorkspaceId;
	  }
	| { readonly scope: "instance"; readonly operation: InstanceOperation };

type ScopedCallOf =
	| {
			readonly ok: true;
			readonly call: ScopedCall;
			readonly workspace: WorkspaceId | null;
	  }
	| { readonly ok: false; readonly failure: OperationFailure };

function scopedCallOf(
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

async function invoke(
	received: OperationCall,
	options: OperationPipelineOptions,
	setting: CallSetting,
): Promise<OperationResult> {
	const operation = options.registry.find(received.operation);
	if (operation === undefined)
		return failed(unknownOperation(received.operation));
	const scoped = scopedCallOf(operation, received.workspace);
	if (!scoped.ok) return failed(scoped.failure);
	const call: CallInScope = { ...received, workspace: scoped.workspace };
	const logger = loggerOf(call, operation, options.logger);
	const key = idempotencyKeyOf(call, operation);
	if (!key.valid) return failed(INVALID_IDEMPOTENCY_KEY);
	try {
		const publisher = publisherOf(operation, options);
		const enqueuer = enqueuerOf(operation, options);
		const restart = restartRequestOf();
		const idempotent =
			key.key === null
				? null
				: idempotentCallOf(call, operation, key.key, options.now());
		const admission = await admissionOf(scoped.call, call, {
			options,
			idempotent,
		});
		if (admission.kind === "replayed")
			return { ok: true, output: admission.answer };
		const { admit } = admission;
		const output = await setting.begin(operation, async (transaction) => {
			const { input, prepared } = await admit(transaction);
			const run = async (): Promise<unknown> => {
				const executed = await executeScoped(
					scoped.call,
					{ input, prepared },
					{ call, transaction },
					{ options, publisher, enqueuer, restart },
				);
				if (IS_AUDITED[operation.kind])
					await recordAuditEntry(
						transaction,
						newAuditEntryOf(call, operation, options, {
							result: "succeeded",
							subject: operation.auditSubjectOf(input, executed),
						}),
					);
				return executed;
			};
			if (idempotent === null) return run();
			return runIdempotently(transaction, idempotent, run);
		});
		if (publisher.hasPublished()) options.eventsCommitted();
		if (enqueuer.hasEnqueued()) options.jobsCommitted();
		if (restart.isRequested()) setting.restartRequested();
		return { ok: true, output };
	} catch (error) {
		if (error instanceof CallFailedError && error.denial !== null)
			return deny(call, operation, options, {
				denial: error.denial,
				failure: error.failure,
				setting,
			});
		return failed(logAndMapFailure(error, logger, operation));
	}
}

function idempotentCallOf(
	call: CallInScope,
	operation: RegisteredOperation,
	key: IdempotencyKey,
	calledAt: Date,
): IdempotentCall {
	return {
		actor: call.actor,
		key,
		operation: operation.name,
		workspace: call.workspace,
		input: call.input,
		calledAt,
	};
}

type Admission = {
	readonly input: unknown;
	readonly prepared: unknown;
};

type AdmissionOf =
	| { readonly kind: "replayed"; readonly answer: unknown }
	| {
			readonly kind: "admitted";
			readonly admit: (transaction: SQL) => Promise<Admission>;
	  };

async function admissionOf(
	scoped: ScopedCall,
	call: OperationCall,
	{
		options,
		idempotent,
	}: {
		readonly options: OperationPipelineOptions;
		readonly idempotent: IdempotentCall | null;
	},
): Promise<AdmissionOf> {
	switch (scoped.scope) {
		case "instance": {
			authorizeOnInstance(
				callerOf(call),
				scoped.operation,
				options.isInstanceAdmin,
			);
			const input = await validInputOf(scoped.operation, call.input);
			if (idempotent !== null) {
				const stored = await findStoredAnswer(options.sql, idempotent);
				if (stored.found) return { kind: "replayed", answer: stored.answer };
			}
			const prepared = await executedBy(() =>
				scoped.operation.prepare(input, {
					sql: statementsIn(options.sql),
					sources: options.sources,
					secretsKey: options.secretsKey,
				}),
			);
			return { kind: "admitted", admit: async () => ({ input, prepared }) };
		}
		case "workspace":
			return {
				kind: "admitted",
				admit: async (transaction) => {
					await authorizeOnWorkspace(
						transaction,
						callerOf(call),
						scoped,
						options.isInstanceAdmin,
					);
					return {
						input: await validInputOf(scoped.operation, call.input),
						prepared: undefined,
					};
				},
			};
	}
}

async function validInputOf(
	operation: RegisteredOperation,
	value: unknown,
): Promise<unknown> {
	const input = await operation.validateInput(value);
	if (!input.valid) throw failedCall(invalidInput(input.issues));
	return input.value;
}

type CallEffects = {
	readonly options: OperationPipelineOptions;
	readonly publisher: Publisher;
	readonly enqueuer: Enqueuer;
	readonly restart: RestartRequest;
};

type RestartRequest = {
	request(): void;
	isRequested(): boolean;
};

function restartRequestOf(): RestartRequest {
	let isRequested = false;
	return {
		request: () => {
			isRequested = true;
		},
		isRequested: () => isRequested,
	};
}

async function executeScoped(
	scoped: ScopedCall,
	{ input, prepared }: Admission,
	{
		call,
		transaction,
	}: { readonly call: OperationCall; readonly transaction: SQL },
	{ options, publisher, enqueuer, restart }: CallEffects,
): Promise<unknown> {
	const { actor } = call;
	switch (scoped.scope) {
		case "workspace": {
			const access = accessOf(scoped.workspace, actor);
			return executeOnWorkspace(
				scoped.operation,
				input,
				contextOf(
					{ actor, workspace: scoped.workspace, transaction },
					options,
					{
						auth: access.auth,
						publish: publisher.publishIn(transaction, scoped.workspace),
						enqueue: enqueuer.enqueueIn(transaction, {
							workspace: scoped.workspace,
							actor,
						}),
						realtime: realtimeOf(
							statementsIn(transaction),
							{
								plugin: ownerName(scoped.operation.owner),
								workspace: scoped.workspace,
								operation: scoped.operation.name,
								kind: scoped.operation.kind,
							},
							options.presenceIn,
						),
						readSetting: settingReaderOf(options.settings, {
							sql: statementsIn(transaction),
							plugin: ownerName(scoped.operation.owner),
							workspace: scoped.workspace,
							actor,
						}),
						contributionsTo: (extensionPoint) =>
							options.contributions.contributionsTo(
								ownerName(scoped.operation.owner),
								extensionPoint,
							),
						findSecret: secretFinderOf({
							sql: statementsIn(transaction),
							key: options.secretsKey,
							plugin: ownerName(scoped.operation.owner),
							capabilities: scoped.operation.capabilities,
							actor,
							workspace: scoped.workspace,
						}),
						exec: binaryStarterOf({
							plugin: ownerName(scoped.operation.owner),
							capabilities: scoped.operation.capabilities,
							setTimer: options.execTimer,
						}),
						collab: collabOf({
							transaction: statementsIn(transaction),
							plugin: ownerName(scoped.operation.owner),
							workspace: scoped.workspace,
							operation: scoped.operation.name,
							kind: scoped.operation.kind,
							grantableRights: options.registry.grantableRights(),
							now: options.now,
						}),
						objects: objectRegisterOf({
							transaction,
							plugin: ownerName(scoped.operation.owner),
							workspace: scoped.workspace,
							operation: scoped.operation.name,
							kind: scoped.operation.kind,
						}),
					},
				),
				access,
			);
		}
		case "instance":
			return executeOnInstance(scoped.operation, input, prepared, {
				actor,
				apiToken: call.apiToken,
				sql: statementsIn(transaction),
				grantableRights: options.registry.grantableRights(),
				operationNames: options.registry.operationNames(),
				isInstanceAdmin: options.isInstanceAdmin,
				deny: (denial, member) => {
					throw deniedExecution(denial, member);
				},
				now: options.now,
				newId: options.newId,
				newApiToken: options.newApiToken,
				newInvitationToken: options.newInvitationToken,
				secretsKey: options.secretsKey,
				publish: publisher.publishInWorkspacesOf(transaction),
				requestRestart: restart.request,
			});
	}
}

async function deny(
	call: CallInScope,
	operation: RegisteredOperation,
	options: OperationPipelineOptions,
	{
		denial: { reason, member },
		failure,
		setting,
	}: {
		readonly denial: AuditedDenial;
		readonly failure: OperationFailure;
		readonly setting: CallSetting;
	},
): Promise<OperationResult> {
	try {
		await setting.recordDenial(
			newAuditEntryOf(call, operation, options, {
				result: "denied",
				reason,
				member,
			}),
		);
	} catch (error) {
		return failed(
			logAndMapFailure(
				error,
				loggerOf(call, operation, options.logger),
				operation,
			),
		);
	}
	return failed(failure);
}

function loggerOf(
	call: OperationCall,
	operation: RegisteredOperation,
	logger: Logger,
): Logger {
	return logger.with({
		correlationId: call.correlationId,
		operation: operation.name,
	});
}

type IdempotencyKeyOfCall =
	| { readonly valid: true; readonly key: IdempotencyKey | null }
	| { readonly valid: false };

function idempotencyKeyOf(
	call: OperationCall,
	operation: RegisteredOperation,
): IdempotencyKeyOfCall {
	if (call.idempotencyKey === null || !operation.takesIdempotencyKey)
		return { valid: true, key: null };
	return parseIdempotencyKey(call.idempotencyKey);
}

const BEGIN_TRANSACTION: Record<
	OperationKind,
	(sql: SQL, body: (transaction: SQL) => Promise<unknown>) => Promise<unknown>
> = {
	query: (sql, body) => sql.begin("read only", body),
	mutation: (sql, body) => sql.begin("isolation level read committed", body),
};

const MEMBERSHIP_LOCK: Record<OperationKind, MembershipLock> = {
	query: "none",
	mutation: "share",
};

const IS_AUDITED: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

const CAN_PUBLISH: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

const CAN_ENQUEUE: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

type CallBody = (transaction: SQL) => Promise<unknown>;

type BeginCall = (
	operation: RegisteredOperation,
	run: CallBody,
) => Promise<unknown>;

function inSchemaOf(operation: RegisteredOperation, run: CallBody): CallBody {
	const schema = schemaOf(operation.owner);
	return async (transaction) => {
		await transaction.unsafe(`SET LOCAL search_path TO "${schema}"`);
		return run(transaction);
	};
}

function inOwnTransaction(sql: SQL): BeginCall {
	return (operation, run) =>
		BEGIN_TRANSACTION[operation.kind](sql, inSchemaOf(operation, run));
}

const searchPathRow = z.object({ search_path: z.string() });

function inSavepointOf(transaction: TransactionSQL): BeginCall {
	return async (operation, run) => {
		const [row]: unknown[] = await transaction`
			SELECT current_setting('search_path') AS search_path`;
		const { search_path } = searchPathRow.parse(row);
		const output = await transaction.savepoint(inSchemaOf(operation, run));
		await transaction`SELECT set_config('search_path', ${search_path}, true)`;
		return output;
	};
}

type AuthorizedCaller = {
	readonly actor: Actor;
	readonly scope: TokenScope;
};

function callerOf(
	call: Pick<OperationCall, "actor" | "apiToken">,
): AuthorizedCaller {
	return {
		actor: call.actor,
		scope: call.apiToken?.scope ?? UNLIMITED_TOKEN_SCOPE,
	};
}

async function authorize(
	transaction: SQL,
	caller: AuthorizedCaller,
	scoped: ScopedCall,
	isInstanceAdmin: (actor: Actor) => boolean,
): Promise<void> {
	switch (scoped.scope) {
		case "instance":
			return authorizeOnInstance(caller, scoped.operation, isInstanceAdmin);
		case "workspace":
			return authorizeOnWorkspace(transaction, caller, scoped, isInstanceAdmin);
	}
}

function requireOperationInScope(
	scope: TokenScope,
	operation: RegisteredOperation,
): void {
	if (!scope.operations.includes(operation.name))
		throw deniedCall("operation_outside_token_scope");
}

function authorizeOnInstance(
	{ actor, scope }: AuthorizedCaller,
	operation: InstanceOperation,
	isInstanceAdmin: (actor: Actor) => boolean,
): void {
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

async function authorizeOnWorkspace(
	transaction: SQL,
	caller: AuthorizedCaller,
	{
		operation,
		workspace,
	}: {
		readonly operation: WorkspaceOperation;
		readonly workspace: WorkspaceId;
	},
	isInstanceAdmin: (actor: Actor) => boolean,
): Promise<void> {
	const membership = await findMembership(
		transaction,
		workspace,
		caller.actor,
		MEMBERSHIP_LOCK[operation.kind],
	);
	if (membership.kind === "no_workspace") throw failedCall(WORKSPACE_NOT_FOUND);
	const decision = decideOnWorkspace(
		caller,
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

type MembershipOfCaller =
	| { readonly kind: "member"; readonly role: RoleName }
	| { readonly kind: "not_member" };

function decideOnWorkspace(
	{ actor, scope }: AuthorizedCaller,
	{
		operation,
		workspace,
		membership,
	}: {
		readonly operation: WorkspaceOperation;
		readonly workspace: WorkspaceId;
		readonly membership: MembershipOfCaller;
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

async function listExecutableOperations(
	request: ExecutableOperationsRequest,
	options: Pick<
		OperationPipelineOptions,
		"sql" | "registry" | "isInstanceAdmin"
	>,
): Promise<ExecutableOperationsResult> {
	const caller = callerOf(request);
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
				caller,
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
	membership: MembershipOfCaller,
): Promise<RightsOfRole> {
	if (membership.kind === "not_member" || isStartRole(membership.role))
		return (role, _right, grantedTo) => grantedTo.has(role);
	const rights = await customRoleRights(transaction, membership.role);
	return (_role, right) => rights.has(right);
}

type CallAccess = {
	readonly auth: OperationAuth;
	throwRecordedDenial(): void;
	hasBeenChecked(): boolean;
};

const REQUIRES_ACCESS_CHECK: Record<OperationTarget, boolean> = {
	object: true,
	workspace: false,
};

function accessOf(workspace: WorkspaceId, actor: Actor): CallAccess {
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

type WorkspaceTransaction = {
	readonly actor: Actor;
	readonly workspace: WorkspaceId;
	readonly transaction: SQL;
};

function contextOf(
	{ actor, workspace, transaction }: WorkspaceTransaction,
	sources: Pick<
		OperationPipelineOptions,
		"now" | "newId" | "random" | "services"
	>,
	effects: Pick<
		OperationContext,
		| "auth"
		| "publish"
		| "enqueue"
		| "realtime"
		| "collab"
		| "readSetting"
		| "objects"
		| "contributionsTo"
		| "findSecret"
		| "exec"
	>,
): OperationContext {
	return {
		actor,
		workspace,
		auth: effects.auth,
		sql: statementsIn(transaction),
		now: sources.now,
		newId: sources.newId,
		random: sources.random,
		publish: effects.publish,
		enqueue: effects.enqueue,
		realtime: effects.realtime,
		collab: effects.collab,
		readSetting: effects.readSetting,
		objects: effects.objects,
		services: (contract) => sources.services.implementationsOf(contract),
		contributionsTo: effects.contributionsTo,
		findSecret: effects.findSecret,
		exec: effects.exec,
	};
}

type Publisher = {
	publishIn(
		transaction: SQL,
		workspace: WorkspaceId,
	): OperationContext["publish"];
	publishInWorkspacesOf(transaction: SQL): InstanceContext["publish"];
	hasPublished(): boolean;
};

function publisherOf(
	operation: RegisteredOperation,
	sources: Pick<OperationPipelineOptions, "events" | "now" | "newEventId">,
): Publisher {
	let hasPublished = false;
	const publishInWorkspacesOf =
		(transaction: SQL): InstanceContext["publish"] =>
		async (definition, payload, workspaces) => {
			if (!CAN_PUBLISH[operation.kind])
				throw new EventPublishedByQueryError(operation.name);
			if (workspaces.length === 0) return;
			await recordEventInWorkspaces(transaction, sources.events, {
				publisher: ownerName(operation.owner),
				definition,
				payload,
				occurredAt: sources.now(),
				occurrences: workspaces.map((workspace) => ({
					id: sources.newEventId(),
					workspace,
				})),
			});
			hasPublished = true;
		};
	return {
		publishIn: (transaction, workspace) => (definition, payload) =>
			publishInWorkspacesOf(transaction)(definition, payload, [workspace]),
		publishInWorkspacesOf,
		hasPublished: () => hasPublished,
	};
}

type Enqueuer = {
	enqueueIn(
		transaction: SQL,
		on: { readonly workspace: WorkspaceId; readonly actor: Actor },
	): OperationContext["enqueue"];
	hasEnqueued(): boolean;
};

function enqueuerOf(
	operation: RegisteredOperation,
	sources: Pick<OperationPipelineOptions, "jobs" | "now" | "newJobId">,
): Enqueuer {
	let hasEnqueued = false;
	return {
		enqueueIn:
			(transaction, { workspace, actor }) =>
			async (definition, payload) => {
				if (!CAN_ENQUEUE[operation.kind])
					throw new JobEnqueuedByQueryError(operation.name);
				await enqueueJob(transaction, sources.jobs, {
					id: sources.newJobId(),
					owner: operation.owner,
					definition,
					payload,
					enqueuedAt: sources.now(),
					workspace,
					trigger: { actor, operation: operation.name },
				});
				hasEnqueued = true;
			},
		hasEnqueued: () => hasEnqueued,
	};
}

function newAuditEntryOf(
	call: Pick<CallInScope, "actor" | "apiToken" | "workspace">,
	operation: RegisteredOperation,
	sources: Pick<OperationPipelineOptions, "now" | "newAuditEntryId">,
	outcome: AuditOutcome,
): NewAuditEntry {
	return {
		id: sources.newAuditEntryId(),
		occurredAt: sources.now(),
		actor: call.actor,
		apiTokenId: call.apiToken?.id ?? null,
		operation: operation.name,
		workspace: call.workspace ?? auditedWorkspaceOf(outcome),
		outcome,
	};
}

function auditedWorkspaceOf(outcome: AuditOutcome): WorkspaceId | null {
	switch (outcome.result) {
		case "succeeded":
			return outcome.subject.workspace;
		case "denied":
			return null;
	}
}

async function executeOnWorkspace(
	operation: WorkspaceOperation,
	input: unknown,
	ctx: OperationContext,
	access: CallAccess,
): Promise<unknown> {
	const executed = await executedBy(async () => {
		try {
			return await operation.execute(input, ctx);
		} finally {
			access.throwRecordedDenial();
		}
	});
	if (REQUIRES_ACCESS_CHECK[operation.target] && !access.hasBeenChecked())
		throw new ObjectAccessUncheckedError(operation.name);
	return validOutputOf(operation, executed);
}

async function executeOnInstance(
	operation: InstanceOperation,
	input: unknown,
	prepared: unknown,
	ctx: InstanceContext,
): Promise<unknown> {
	return validOutputOf(
		operation,
		await executedBy(() => operation.execute(input, ctx, prepared)),
	);
}

async function executedBy(run: () => Promise<unknown>): Promise<unknown> {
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

async function validOutputOf(
	operation: RegisteredOperation,
	executed: unknown,
): Promise<unknown> {
	const output = await operation.validateOutput(executed);
	if (!output.valid) throw new InvalidOutputError(output.issues);
	return output.value;
}

function logAndMapFailure(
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

function failed(failure: OperationFailure): OperationResult {
	return { ok: false, failure };
}
