import {
	type Actor,
	actorId,
	type CollabDoc,
	isActorId,
	type ObjectRef,
	type PresenceState,
	type Sql,
	type WorkspaceId,
	workspaceId,
} from "@workbench/sdk";
import { SQL } from "bun";
import type { NamedActor } from "../actor-id.ts";
import { ScopeList } from "../api-tokens.ts";
import { collabReaderOf, createCollabStore } from "../collab-documents.ts";
import { CollabDocumentSync, isDocumentFrame } from "../collab-sync.ts";
import { Secret } from "../config.ts";
import { createEventDelivery } from "../event-delivery.ts";
import { type SetTimer, setSystemTimer } from "../hook-timeout.ts";
import { createJobQueue } from "../job-queue.ts";
import type { PluginPackage, RunningPlugins } from "../kernel.ts";
import type { Logger } from "../logger.ts";
import { grantMembership } from "../memberships.ts";
import type { OperationResult } from "../operation-call.ts";
import {
	createOperationPipeline,
	type OperationPipeline,
} from "../operation-pipeline.ts";
import { isInstanceAdminOf } from "../operation-registry.ts";
import { readPluginPackage } from "../plugin-discovery.ts";
import { quote } from "../quote.ts";
import {
	base64Of,
	bytesOfBase64,
	type ClientFrame,
	objectKeyOf,
	type ServerFrame,
} from "../realtime-frames.ts";
import type { RealtimeConnection } from "../realtime-hub.ts";
import { createRealtimeHub } from "../realtime-hub.ts";
import { roleName } from "../role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	type MigrationRunner,
	migrateCoreSchema,
} from "../schema-migrations.ts";
import type { SourcesClient } from "../sources-client.ts";
import { isDeactivatedOrMissingUser } from "../users.ts";
import { createWorkspace } from "../workspaces.ts";
import { OFFLINE_SOURCES } from "./fake-source.ts";
import { startInstancePlugins } from "./instance-plugins.ts";
import { createFreshDatabase, type FreshDatabase } from "./postgres.ts";
import { ReceivedFrames } from "./received-frames.ts";
import { type LogEntry, recordingLogger } from "./recording-logger.ts";

export type { SetTimer } from "../hook-timeout.ts";
export type { PluginPackage } from "../kernel.ts";
export type {
	FailureKind,
	OperationFailure,
	OperationResult,
} from "../operation-call.ts";

import { EVERY_JOB } from "../worker-jobs.ts";
import { testSecretsKey } from "./secrets-key.ts";

export type {
	CollabDoc,
	ObjectPresence,
	ObjectRef,
	PresenceState,
} from "@workbench/sdk";
export type { ServerFrame } from "../realtime-frames.ts";
export type { ValidationIssue } from "../schema-validation.ts";
export type { SourceFetcher, SourcesClient } from "../sources-client.ts";
export { sourcesClientOf } from "../sources-client.ts";
export {
	type FakeSource,
	OFFLINE_SOURCES,
	startFakeSource,
} from "./fake-source.ts";

export { type ManualTimer, manualTimer } from "./manual-timer.ts";

export type OperationHarnessOptions = {
	readonly plugins: readonly PluginPackage[];
	readonly rejectedPlugins?: readonly string[];
	readonly now?: () => Date;
	readonly newId?: () => string;
	readonly newAuditEntryId?: () => string;
	readonly random?: () => number;
	readonly newCorrelationId?: () => string;
	readonly instanceAdmins?: readonly Actor[];
	readonly connections?: number;
	readonly execTimer?: SetTimer;
	readonly sources?: SourcesClient;
	readonly workbenchVersion?: string;
};

export type HarnessMember = {
	readonly actor: NamedActor;
	readonly role: string;
};

export type HarnessUser = {
	readonly id: string;
	readonly name: string;
};

export type HarnessCall = {
	readonly actor: Actor;
	readonly workspace: string | null;
	readonly operation: string;
	readonly input: unknown;
	readonly idempotencyKey?: string;
};

export type HarnessDocument = {
	readonly frame: ServerFrame;
	readonly doc: CollabDoc;
	sendEdit(update: Uint8Array): void;
	close(): void;
};

export type HarnessClient = {
	subscribe(workspace: string, channel: string): Promise<ServerFrame>;
	enter(
		workspace: string,
		object: ObjectRef,
		state: PresenceState,
	): Promise<ServerFrame>;
	leave(workspace: string, object: ObjectRef): void;
	openDocument(workspace: string, object: ObjectRef): Promise<HarnessDocument>;
	settled(): Promise<void>;
	next(): Promise<ServerFrame>;
	close(): void;
};

export type OperationHarness = {
	readonly logEntries: readonly LogEntry[];
	readonly sql: SQL;
	readonly databaseUrl: string;
	restartsRequested(): number;
	createWorkspace(
		name: string,
		members: readonly HarnessMember[],
	): Promise<WorkspaceId>;
	createUser(user: HarnessUser): Promise<Actor>;
	call(call: HarnessCall): Promise<OperationResult>;
	connectClient(actor: Actor): HarnessClient;
	deliverEvents(): Promise<void>;
	redeliverEvents(): Promise<void>;
	runJobs(): Promise<void>;
	stop(): Promise<void>;
};

export class HarnessStartError extends Error {
	constructor(problem: string) {
		super(`the operation harness could not start: ${problem}`);
		this.name = "HarnessStartError";
	}
}

async function knownMemberOf(sql: Sql, named: NamedActor): Promise<Actor> {
	if (
		named.kind === "user" &&
		(!isActorId(named.id) || (await isDeactivatedOrMissingUser(sql, named.id)))
	)
		throw new UnknownHarnessUserError(named.id);
	return { kind: named.kind, id: actorId(named.id) };
}

export class UnknownHarnessUserError extends Error {
	constructor(id: string) {
		super(
			`no user has the id ${quote(id)}; create it with harness.createUser before making it a member`,
		);
		this.name = "UnknownHarnessUserError";
	}
}

const FIXED_NOW = new Date("2026-11-26T08:00:00.000Z");

const FIXED_RANDOM = 0.5;

const OPERATION_ID_GROUP = "8000";

const AUDIT_ENTRY_ID_GROUP = "a000";

const EVENT_ID_GROUP = "e000";

const COLLAB_EVENT_ID_GROUP = "e100";

const JOB_ID_GROUP = "b000";

const EVENT_HANDLER_ID_GROUP = "c000";

const JOB_RUN_ID_GROUP = "d000";

const PLUGIN_SERVICE_ACCOUNT_ID_GROUP = "9000";

const NOT_STOPPED = new AbortController().signal;

const HOOK_TIMEOUT_MS = 10_000;

const CONNECTION_TIMEOUT_MS = 10_000;

const STATEMENT_TIMEOUT_MS = 60_000;

export async function pluginPackageAt(
	directory: string,
): Promise<PluginPackage> {
	const { packages, unreadable } = await readPluginPackage(directory);
	const [found] = packages;
	if (found !== undefined) return found;
	throw new HarnessStartError(
		unreadable[0]?.problem ?? `${directory} contains no plugin package`,
	);
}

export async function startOperationHarness(
	options: OperationHarnessOptions,
): Promise<OperationHarness> {
	const now = options.now ?? (() => FIXED_NOW);
	const { logger, entries } = recordingLogger(now);
	const database = await createFreshDatabase();
	try {
		const runner: MigrationRunner = {
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: CONNECTION_TIMEOUT_MS,
			statementTimeoutMs: STATEMENT_TIMEOUT_MS,
			logger,
		};
		const core = await migrateCoreSchema(
			runner,
			CORE_MIGRATIONS_DIRECTORY,
			NOT_STOPPED,
		);
		if (core !== "migrated")
			throw new HarnessStartError("the core schema was not migrated");
		const plugins = await startInstancePlugins({
			sql: database.sql,
			runner,
			packages: options.plugins,
			now,
			newId: sequentialIds(PLUGIN_SERVICE_ACCOUNT_ID_GROUP),
			sources: options.sources ?? OFFLINE_SOURCES,
			workbenchVersion: options.workbenchVersion,
			logger,
		});
		const rejected = new Set(options.rejectedPlugins);
		const failure = plugins.failures.find(
			(failure) => !rejected.has(failure.plugin),
		);
		if (failure !== undefined) {
			await plugins.deactivate();
			throw new HarnessStartError(failure.detail);
		}
		return harnessOf(database, plugins, options, { now, logger, entries });
	} catch (error) {
		await database.drop();
		throw error;
	}
}

function harnessOf(
	database: FreshDatabase,
	plugins: RunningPlugins,
	options: OperationHarnessOptions,
	{
		now,
		logger,
		entries,
	}: {
		readonly now: () => Date;
		readonly logger: Logger;
		readonly entries: readonly LogEntry[];
	},
): OperationHarness {
	const newId = options.newId ?? sequentialIds(OPERATION_ID_GROUP);
	const random = options.random ?? (() => FIXED_RANDOM);
	const newJobId = sequentialIds(JOB_ID_GROUP);
	let restartsRequested = 0;
	const calls =
		options.connections === undefined
			? database.sql
			: new SQL(database.url, { max: options.connections });
	const realtime = createRealtimeHub({
		sql: database.sql,
		logger,
		setTimer: setSystemTimer,
		documents: createCollabStore({
			sql: database.sql,
			events: plugins.events,
			startRolesGranting: (right) =>
				plugins.operations.startRolesGranting(right),
			now,
			newId: sequentialIds(COLLAB_EVENT_ID_GROUP),
			eventsCommitted: () => {},
		}),
	});
	const pipeline: OperationPipeline = createOperationPipeline({
		sql: calls,
		registry: plugins.operations,
		settings: plugins.settings,
		services: plugins.services,
		contributions: plugins.contributions,
		events: plugins.events,
		now,
		newId,
		newAuditEntryId:
			options.newAuditEntryId ?? sequentialIds(AUDIT_ENTRY_ID_GROUP),
		newEventId: sequentialIds(EVENT_ID_GROUP),
		eventsCommitted: () => {},
		jobs: plugins.jobs,
		newJobId,
		jobsCommitted: () => {},
		restartRequested: () => {
			restartsRequested += 1;
		},
		random,
		newApiToken: sequentialTokens("wbt_harness-token"),
		newInvitationToken: sequentialTokens("wbi_harness-token"),
		secretsKey: testSecretsKey(),
		sources: options.sources ?? OFFLINE_SOURCES,
		execTimer: options.execTimer ?? setSystemTimer,
		isInstanceAdmin: isInstanceAdminOf(options.instanceAdmins ?? []),
		presenceIn: realtime.presenceIn,
		logger,
	});
	const delivery = createEventDelivery({
		sql: database.sql,
		cancellation: database.cancellation,
		events: plugins.events,
		hasCoreSchema: () => true,
		now,
		newId: sequentialIds(EVENT_HANDLER_ID_GROUP),
		random,
		handlerTimeout: { ms: HOOK_TIMEOUT_MS, setTimer: setSystemTimer },
		pipeline,
		collabReader: collabReaderOf,
		logger,
	});
	const jobQueue = createJobQueue({
		sql: database.sql,
		cancellation: database.cancellation,
		share: EVERY_JOB,
		jobs: plugins.jobs,
		hasCoreSchema: () => true,
		now,
		newId: sequentialIds(JOB_RUN_ID_GROUP),
		newJobId,
		random,
		runTimeout: { ms: HOOK_TIMEOUT_MS, setTimer: setSystemTimer },
		pipeline,
		logger,
	});
	const newCorrelationId =
		options.newCorrelationId ?? sequentialCorrelationIds();
	return {
		logEntries: entries,
		restartsRequested: () => restartsRequested,
		sql: database.sql,
		databaseUrl: database.url,
		createWorkspace: async (name, members) => {
			const id = workspaceId(newId());
			const createdAt = now();
			await database.sql.begin(async (transaction) => {
				await createWorkspace(transaction, { id, name, createdAt });
				for (const { actor, role } of members) {
					await grantMembership(transaction, {
						workspace: id,
						actor: await knownMemberOf(transaction, actor),
						role: roleName(role),
						createdAt,
					});
				}
			});
			return id;
		},
		createUser: async ({ id, name }) => {
			const user: Actor = { kind: "user", id: actorId(id) };
			await database.sql`
				INSERT INTO core.users (id, name, password_hash, created_at)
				VALUES (${user.id}, ${name}, NULL, ${now()})`;
			return user;
		},
		call: ({ idempotencyKey, ...call }) =>
			pipeline.invoke({
				...call,
				apiToken: null,
				idempotencyKey: idempotencyKey ?? null,
				correlationId: newCorrelationId(),
			}),
		connectClient: (actor) => {
			const frames = new ReceivedFrames<ServerFrame>();
			const syncs = new Map<string, CollabDocumentSync>();
			const connection = realtime.connect(
				{ actor, workspaces: ScopeList.UNLIMITED },
				(frame) => {
					if (isDocumentFrame(frame))
						syncs.get(objectKeyOf(frame))?.receive(frame);
					frames.receive(frame);
				},
				logger,
			);
			const handling = new Set<Promise<void>>();
			const send = (frame: ClientFrame) => {
				const handled = handle(connection, frame);
				handling.add(handled);
				const forget = () => handling.delete(handled);
				handled.then(forget, forget);
			};
			return {
				subscribe: async (workspace, channel) => {
					await connection.subscribe(workspace, channel);
					return frames.next();
				},
				enter: async (workspace, object, state) => {
					await connection.enter(workspace, object, state);
					return frames.next();
				},
				leave: (workspace, object) => connection.leave(workspace, object),
				openDocument: async (workspace, object) => {
					const addressed = { workspace, object };
					const close = () => {
						sync.stop();
						syncs.delete(objectKeyOf(addressed));
						send(sync.closeFrame());
					};
					const sync = new CollabDocumentSync(addressed, send, close);
					syncs.set(objectKeyOf(addressed), sync);
					send(sync.openFrame());
					await settle(handling);
					const sendEdit = (update: Uint8Array) =>
						send({
							type: "edit_document",
							...addressed,
							update: base64Of(update),
						});
					return {
						frame: await frames.next(),
						get doc() {
							return sync.doc;
						},
						sendEdit,
						close,
					};
				},
				settled: () => settle(handling),
				next: () => frames.next(),
				close: () => connection.close(),
			};
		},
		deliverEvents: () => delivery.deliverDue(NOT_STOPPED),
		redeliverEvents: async () => {
			await database.sql`
				UPDATE core.event_deliveries
				SET delivered_at = NULL, next_attempt_at = ${now()}
				WHERE delivered_at IS NOT NULL`;
			await delivery.deliverDue(NOT_STOPPED);
		},
		runJobs: () => jobQueue.runDue(NOT_STOPPED),
		stop: async () => {
			try {
				await plugins.deactivate();
			} finally {
				await realtime.stop();
				if (calls !== database.sql) await calls.close();
				await database.drop();
			}
		},
	};
}

async function handle(
	connection: RealtimeConnection,
	frame: ClientFrame,
): Promise<void> {
	switch (frame.type) {
		case "subscribe":
			return connection.subscribe(frame.workspace, frame.channel);
		case "unsubscribe":
			return connection.unsubscribe(frame.workspace, frame.channel);
		case "enter":
			return connection.enter(frame.workspace, frame.object, {
				cursor: frame.cursor,
				selection: frame.selection,
			});
		case "leave":
			return connection.leave(frame.workspace, frame.object);
		case "open_document":
			return connection.openDocument(frame.workspace, frame.object, {
				stateVector: bytesOfBase64(frame.stateVector),
				documentId: frame.documentId ?? null,
			});
		case "edit_document":
			return connection.editDocument(
				frame.workspace,
				frame.object,
				bytesOfBase64(frame.update),
				frame.documentId ?? null,
			);
		case "close_document":
			return connection.closeDocument(frame.workspace, frame.object);
	}
}

async function settle(handling: ReadonlySet<Promise<void>>): Promise<void> {
	while (handling.size > 0) await Promise.all([...handling]);
}

function sequentialIds(group: string): () => string {
	let issued = 0;
	return () => {
		issued += 1;
		return `00000000-0000-4000-${group}-${String(issued).padStart(12, "0")}`;
	};
}

function sequentialTokens(prefix: string): () => Secret {
	let issued = 0;
	return () => {
		issued += 1;
		return new Secret(`${prefix}-${issued}`);
	};
}

function sequentialCorrelationIds(): () => string {
	let issued = 0;
	return () => {
		issued += 1;
		return `harness-call-${issued}`;
	};
}
