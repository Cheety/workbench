import type { Actor, OperationContext, WorkspaceId } from "@workbench/sdk";
import type { SQL } from "bun";
import type { NewAuditEntry } from "./audit.ts";
import type { ContributionRegistry } from "./contribution-registry.ts";
import type { EventRegistry } from "./event-registry.ts";
import type { SetTimer } from "./hook-timeout.ts";
import type { JobRegistry } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import {
	denialBufferOf,
	newAuditEntryOf,
	recordDenialInTransaction,
	recordSucceededOperation,
} from "./operation-audit.ts";
import {
	accessOf,
	authorizeAgain,
	authorizeOnInstance,
	authorizeOnWorkspace,
	type CallAccess,
	type ExecutableOperationsRequest,
	type ExecutableOperationsResult,
	listExecutableOperations,
	REQUIRES_ACCESS_CHECK,
	type ScopedCall,
	scopedCallOf,
} from "./operation-authorization.ts";
import type {
	OperationCall,
	OperationFailure,
	OperationResult,
} from "./operation-call.ts";
import {
	type Enqueuer,
	enqueuerOf,
	instanceContextOf,
	type Publisher,
	publisherOf,
	type RestartRequest,
	restartRequestOf,
	workspaceContextOf,
} from "./operation-context.ts";
import {
	type AuditedDenial,
	CallFailedError,
	executedBy,
	failed,
	INVALID_IDEMPOTENCY_KEY,
	logAndMapFailure,
	ObjectAccessUncheckedError,
	unknownOperation,
	validInputOf,
	validOutputOf,
} from "./operation-failures.ts";
import {
	type CallIdempotency,
	callIdempotencyOf,
} from "./operation-idempotency.ts";
import type { NestedPipeline } from "./operation-invoker.ts";
import type {
	InstanceContext,
	InstanceOperation,
	OperationRegistry,
	RegisteredOperation,
	WorkspaceOperation,
} from "./operation-registry.ts";
import {
	type BeginCall,
	inOwnTransaction,
	inSavepointOf,
} from "./operation-transactions.ts";
import type { PresenceLookup } from "./realtime.ts";
import type { Secret } from "./secret.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type { ServiceRegistry } from "./service-registry.ts";
import type { SettingLookup } from "./settings.ts";
import type { SourcesClient } from "./sources-client.ts";
import { statementsIn } from "./transaction-statements.ts";

export type {
	ExecutableOperationsRequest,
	ExecutableOperationsResult,
} from "./operation-authorization.ts";
export {
	denialsOf,
	INVALID_IDEMPOTENCY_KEY,
	WORKSPACE_NOT_EXPECTED,
} from "./operation-failures.ts";

type CallInScope = OperationCall & { readonly workspace: WorkspaceId | null };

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

export type OperationPipeline = NestedPipeline & {
	invoke(call: OperationCall): Promise<OperationResult>;
	listExecutableOperations(
		request: ExecutableOperationsRequest,
	): Promise<ExecutableOperationsResult>;
};

export function createOperationPipeline(
	options: OperationPipelineOptions,
): OperationPipeline {
	const recordNow = recordDenialInTransaction(options.sql);
	return {
		invoke: (call) =>
			invoke(call, options, {
				begin: inOwnTransaction(options.sql),
				recordDenial: recordNow,
				eventsCommitted: options.eventsCommitted,
				jobsCommitted: options.jobsCommitted,
				restartRequested: options.restartRequested,
			}),
		listExecutableOperations: (request) =>
			listExecutableOperations(request, options),
		nestedCalls: () => {
			const denials = denialBufferOf(options.sql);
			const notifications = deferredNotifications(options);
			return {
				invokeWithin: (transaction, call) =>
					invoke(call, options, {
						begin: inSavepointOf(transaction),
						recordDenial: async (entry) => {
							denials.bufferDenial(entry);
						},
						...notifications,
					}),
				authorizeWithin: (transaction, reauthorization) =>
					authorizeAgain(transaction, reauthorization, {
						options,
						recordDenial: denials.bufferDenial,
					}),
				recordDenials: denials.recordDenials,
				committed: notifications.notifyCommitted,
			};
		},
	};
}

type CommitNotifications = Pick<
	OperationPipelineOptions,
	"eventsCommitted" | "jobsCommitted" | "restartRequested"
>;

function deferredNotifications(
	target: CommitNotifications,
): CommitNotifications & { notifyCommitted(): void } {
	let hasPublishedEvents = false;
	let hasEnqueuedJobs = false;
	let isRestartRequested = false;
	return {
		eventsCommitted: () => {
			hasPublishedEvents = true;
		},
		jobsCommitted: () => {
			hasEnqueuedJobs = true;
		},
		restartRequested: () => {
			isRestartRequested = true;
		},
		notifyCommitted: () => {
			if (hasPublishedEvents) {
				hasPublishedEvents = false;
				target.eventsCommitted();
			}
			if (hasEnqueuedJobs) {
				hasEnqueuedJobs = false;
				target.jobsCommitted();
			}
			if (isRestartRequested) {
				isRestartRequested = false;
				target.restartRequested();
			}
		},
	};
}

type CallSetting = CommitNotifications & {
	readonly begin: BeginCall;
	recordDenial(entry: NewAuditEntry): Promise<void>;
};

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
	try {
		const idempotencyCheck = callIdempotencyOf(call, operation, options.now);
		if (!idempotencyCheck.valid) return failed(INVALID_IDEMPOTENCY_KEY);
		const { idempotency } = idempotencyCheck;
		const publisher = publisherOf(operation, options);
		const enqueuer = enqueuerOf(operation, options);
		const restart = restartRequestOf();
		const admission = await admissionOf(scoped.call, call, {
			options,
			idempotency,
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
				await recordSucceededOperation(transaction, call, operation, {
					input,
					output: executed,
					sources: options,
				});
				return executed;
			};
			if (idempotency === null) return run();
			return idempotency.run(transaction, run);
		});
		if (publisher.hasPublished()) setting.eventsCommitted();
		if (enqueuer.hasEnqueued()) setting.jobsCommitted();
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
		idempotency,
	}: {
		readonly options: OperationPipelineOptions;
		readonly idempotency: CallIdempotency | null;
	},
): Promise<AdmissionOf> {
	switch (scoped.scope) {
		case "instance": {
			authorizeOnInstance(call, scoped.operation, options.isInstanceAdmin);
			const input = await validInputOf(scoped.operation, call.input);
			if (idempotency !== null) {
				const stored = await idempotency.findReplay(options.sql);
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
						call,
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

type CallEffects = {
	readonly options: OperationPipelineOptions;
	readonly publisher: Publisher;
	readonly enqueuer: Enqueuer;
	readonly restart: RestartRequest;
};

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
				workspaceContextOf(
					{
						actor,
						workspace: scoped.workspace,
						operation: scoped.operation,
						transaction,
					},
					options,
					{ auth: access.auth, publisher, enqueuer },
				),
				access,
			);
		}
		case "instance":
			return executeOnInstance(
				scoped.operation,
				input,
				prepared,
				instanceContextOf(
					{ actor, apiToken: call.apiToken, transaction },
					options,
					{ publisher, restart },
				),
			);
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
