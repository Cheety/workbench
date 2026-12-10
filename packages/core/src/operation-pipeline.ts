import type {
	Actor,
	OperationContext,
	OperationKind,
	WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import type { NewAuditEntry } from "./audit.ts";
import { binaryStarterOf } from "./binaries.ts";
import { collabOf } from "./collab-documents.ts";
import type { ContributionRegistry } from "./contribution-registry.ts";
import { recordEventInWorkspaces } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { enqueueJob } from "./job-enqueueing.ts";
import type { JobRegistry } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import { objectRegisterOf } from "./object-register.ts";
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
	type AuditedDenial,
	CallFailedError,
	deniedExecution,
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
import { ownerName } from "./owner.ts";
import { quote } from "./quote.ts";
import { type PresenceLookup, realtimeOf } from "./realtime.ts";
import type { Secret } from "./secret.ts";
import { secretFinderOf } from "./secrets.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type { ServiceRegistry } from "./service-registry.ts";
import { settingReaderOf } from "./setting-operations.ts";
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

export function createOperationPipeline(
	options: OperationPipelineOptions,
): OperationPipeline {
	const recordNow = recordDenialInTransaction(options.sql);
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
			const denials = denialBufferOf(options.sql);
			let isRestartRequested = false;
			return {
				invokeWithin: (transaction, call) =>
					invoke(call, options, {
						begin: inSavepointOf(transaction),
						recordDenial: async (entry) => {
							denials.bufferDenial(entry);
						},
						restartRequested: () => {
							isRestartRequested = true;
						},
					}),
				authorizeWithin: (transaction, reauthorization) =>
					authorizeAgain(transaction, reauthorization, {
						options,
						recordDenial: denials.bufferDenial,
					}),
				recordDenials: denials.recordDenials,
				committed: () => {
					if (!isRestartRequested) return;
					isRestartRequested = false;
					options.restartRequested();
				},
			};
		},
	};
}

type CallSetting = {
	readonly begin: BeginCall;
	recordDenial(entry: NewAuditEntry): Promise<void>;
	restartRequested(): void;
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

const CAN_PUBLISH: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

const CAN_ENQUEUE: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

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
