import type {
	Actor,
	OperationAuth,
	OperationContext,
	OperationKind,
	WorkspaceId,
} from "@workbench/sdk";
import type { SQL } from "bun";
import type { CallingToken } from "./api-tokens.ts";
import { binaryStarterOf } from "./binaries.ts";
import { collabOf } from "./collab-documents.ts";
import type { ContributionRegistry } from "./contribution-registry.ts";
import { recordEventInWorkspaces } from "./event-outbox.ts";
import type { EventRegistry } from "./event-registry.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { enqueueJob } from "./job-enqueueing.ts";
import type { JobRegistry } from "./job-registry.ts";
import { objectRegisterOf } from "./object-register.ts";
import { deniedExecution } from "./operation-failures.ts";
import type {
	InstanceContext,
	OperationRegistry,
	RegisteredOperation,
	WorkspaceOperation,
} from "./operation-registry.ts";
import { ownerName } from "./owner.ts";
import { quote } from "./quote.ts";
import { type PresenceLookup, realtimeOf } from "./realtime.ts";
import type { Secret } from "./secret.ts";
import { secretFinderOf } from "./secrets.ts";
import type { SecretsKey } from "./secrets-key.ts";
import type { ServiceRegistry } from "./service-registry.ts";
import { settingReaderOf } from "./setting-operations.ts";
import type { SettingLookup } from "./settings.ts";
import { statementsIn } from "./transaction-statements.ts";

const CAN_PUBLISH: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

class EventPublishedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} published an event; only a mutation publishes events`,
		);
		this.name = "EventPublishedByQueryError";
	}
}

export type EventPublishSources = {
	readonly events: EventRegistry;
	readonly now: () => Date;
	readonly newEventId: () => string;
};

export type Publisher = {
	publishIn(
		transaction: SQL,
		workspace: WorkspaceId,
	): OperationContext["publish"];
	publishInWorkspacesOf(transaction: SQL): InstanceContext["publish"];
	hasPublished(): boolean;
};

export function publisherOf(
	operation: RegisteredOperation,
	sources: EventPublishSources,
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

const CAN_ENQUEUE: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

class JobEnqueuedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} enqueued a job; only a mutation enqueues jobs`,
		);
		this.name = "JobEnqueuedByQueryError";
	}
}

export type JobEnqueueSources = {
	readonly jobs: JobRegistry;
	readonly now: () => Date;
	readonly newJobId: () => string;
};

export type Enqueuer = {
	enqueueIn(
		transaction: SQL,
		on: { readonly workspace: WorkspaceId; readonly actor: Actor },
	): OperationContext["enqueue"];
	hasEnqueued(): boolean;
};

export function enqueuerOf(
	operation: RegisteredOperation,
	sources: JobEnqueueSources,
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

export type RestartRequest = {
	request(): void;
	isRequested(): boolean;
};

export function restartRequestOf(): RestartRequest {
	let isRequested = false;
	return {
		request: () => {
			isRequested = true;
		},
		isRequested: () => isRequested,
	};
}

export type WorkspaceCallScope = {
	readonly actor: Actor;
	readonly workspace: WorkspaceId;
	readonly operation: WorkspaceOperation;
	readonly transaction: SQL;
};

export type WorkspaceContextSources = {
	readonly settings: SettingLookup;
	readonly services: ServiceRegistry;
	readonly contributions: ContributionRegistry;
	readonly secretsKey: SecretsKey;
	readonly execTimer: SetTimer;
	readonly presenceIn: PresenceLookup;
	readonly registry: OperationRegistry;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly random: () => number;
};

export type WorkspaceCallEffects = {
	readonly auth: OperationAuth;
	readonly publisher: Publisher;
	readonly enqueuer: Enqueuer;
};

export function workspaceContextOf(
	{ actor, workspace, operation, transaction }: WorkspaceCallScope,
	sources: WorkspaceContextSources,
	{ auth, publisher, enqueuer }: WorkspaceCallEffects,
): OperationContext {
	const sql = statementsIn(transaction);
	const plugin = ownerName(operation.owner);
	const scope = {
		plugin,
		workspace,
		operation: operation.name,
		kind: operation.kind,
	};
	return {
		actor,
		workspace,
		auth,
		sql,
		now: sources.now,
		newId: sources.newId,
		random: sources.random,
		publish: publisher.publishIn(transaction, workspace),
		enqueue: enqueuer.enqueueIn(transaction, { workspace, actor }),
		realtime: realtimeOf(sql, scope, sources.presenceIn),
		collab: collabOf({
			...scope,
			transaction: sql,
			grantableRights: sources.registry.grantableRights(),
			now: sources.now,
		}),
		readSetting: settingReaderOf(sources.settings, {
			sql,
			plugin,
			workspace,
			actor,
		}),
		objects: objectRegisterOf({
			...scope,
			transaction,
		}),
		services: (contract) => sources.services.implementationsOf(contract),
		contributionsTo: (extensionPoint) =>
			sources.contributions.contributionsTo(plugin, extensionPoint),
		findSecret: secretFinderOf({
			sql,
			key: sources.secretsKey,
			plugin,
			capabilities: operation.capabilities,
			actor,
			workspace,
		}),
		exec: binaryStarterOf({
			plugin,
			capabilities: operation.capabilities,
			setTimer: sources.execTimer,
		}),
	};
}

export type InstanceCallScope = {
	readonly actor: Actor;
	readonly apiToken: CallingToken | null;
	readonly transaction: SQL;
};

export type InstanceContextSources = {
	readonly registry: OperationRegistry;
	readonly isInstanceAdmin: (actor: Actor) => boolean;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly newApiToken: () => Secret;
	readonly newInvitationToken: () => Secret;
	readonly secretsKey: SecretsKey;
};

export type InstanceCallEffects = {
	readonly publisher: Publisher;
	readonly restart: RestartRequest;
};

export function instanceContextOf(
	{ actor, apiToken, transaction }: InstanceCallScope,
	sources: InstanceContextSources,
	{ publisher, restart }: InstanceCallEffects,
): InstanceContext {
	return {
		actor,
		apiToken,
		sql: statementsIn(transaction),
		grantableRights: sources.registry.grantableRights(),
		operationNames: sources.registry.operationNames(),
		isInstanceAdmin: sources.isInstanceAdmin,
		deny: (denial, member) => {
			throw deniedExecution(denial, member);
		},
		now: sources.now,
		newId: sources.newId,
		newApiToken: sources.newApiToken,
		newInvitationToken: sources.newInvitationToken,
		secretsKey: sources.secretsKey,
		publish: publisher.publishInWorkspacesOf(transaction),
		requestRestart: restart.request,
	};
}
