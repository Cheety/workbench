import type { SQL } from "bun";
import { authenticateToken, newApiToken } from "./api-tokens.ts";
import type { PluginClient } from "./client/client-catalog.ts";
import { collabReaderOf, createCollabStore } from "./collab-documents.ts";
import type { Config } from "./config.ts";
import { createEventDelivery } from "./event-outbox.ts";
import type { SetTimer } from "./hook-timeout.ts";
import type { HttpApi } from "./http-api.ts";
import { isInstanceAdminOf } from "./instance-admins.ts";
import type { InstanceStart } from "./instance-start.ts";
import { newInvitationToken } from "./invitations.ts";
import { createJobQueue } from "./job-queue.ts";
import type { Logger } from "./logger.ts";
import { newOidcLoginChecks } from "./oidc-api.ts";
import { connectOidcProvider, type OidcFetch } from "./oidc-provider.ts";
import { createOperationPipeline } from "./operation-pipeline.ts";
import { type PollLoop, startPollLoop } from "./poll-loop.ts";
import { createRealtimeHub, type RealtimeHub } from "./realtime-hub.ts";
import { createSessions, newSessionToken } from "./sessions.ts";
import { type SourceFetcher, sourcesClientOf } from "./sources-client.ts";
import type { ProcessRole } from "./worker-jobs.ts";

const EVENT_DELIVERY_POLL_INTERVAL_MS = 1_000;

const JOB_QUEUE_POLL_INTERVAL_MS = 1_000;

const OIDC_PROVIDER_TIMEOUT_MS = 10_000;

export type InstanceCompositionOptions = {
	readonly sql: SQL;
	readonly cancellation: SQL;
	readonly instance: Pick<
		InstanceStart,
		| "operations"
		| "settings"
		| "services"
		| "contributions"
		| "events"
		| "jobs"
		| "hasCoreSchema"
		| "activePlugins"
	>;
	readonly config: Pick<
		Config,
		| "pluginHookTimeoutMs"
		| "pluginArtifactMaxBytes"
		| "instanceAdmins"
		| "oidc"
		| "secretsKey"
		| "jobShare"
	>;
	readonly oidcFetch: OidcFetch;
	readonly sourceFetch: SourceFetcher;
	readonly pluginClients: Pick<ReadonlyMap<string, PluginClient>, "get">;
	readonly now: () => Date;
	readonly newId: () => string;
	readonly random: () => number;
	readonly randomBytes: (length: number) => Uint8Array;
	readonly setTimer: SetTimer;
	readonly restartRequested: () => void;
	readonly logger: Logger;
};

const NO_EVENT_DELIVERY: PollLoop = { wake: () => {}, stop: async () => {} };

// Events reach their subscribers from the main process only; a Worker-Prozess
// runs jobs and leaves the events its jobs commit to the main process.
const EVENT_DELIVERY_OF: Record<
	ProcessRole,
	(start: () => PollLoop) => PollLoop
> = {
	main: (start) => start(),
	worker: () => NO_EVENT_DELIVERY,
};

export type ComposedInstance = {
	readonly api: HttpApi;
	readonly eventDelivery: PollLoop;
	readonly jobQueue: PollLoop;
	readonly realtime: RealtimeHub;
};

export async function composeInstance(
	options: InstanceCompositionOptions,
): Promise<ComposedInstance> {
	const { sql, cancellation, instance, config, now, newId, random } = options;
	const { setTimer, logger } = options;
	const realtime = createRealtimeHub({
		sql,
		logger,
		setTimer,
		documents: createCollabStore({
			sql,
			events: instance.events,
			startRolesGranting: (right) =>
				instance.operations.startRolesGranting(right),
			now,
			newId,
			eventsCommitted: () => eventDelivery.wake(),
		}),
	});
	const isInstanceAdmin = isInstanceAdminOf(config.instanceAdmins);
	const pipeline = createOperationPipeline({
		sql,
		registry: instance.operations,
		settings: instance.settings,
		services: instance.services,
		contributions: instance.contributions,
		events: instance.events,
		now,
		newId,
		newAuditEntryId: newId,
		newEventId: newId,
		eventsCommitted: () => eventDelivery.wake(),
		jobs: instance.jobs,
		newJobId: newId,
		jobsCommitted: () => jobQueue.wake(),
		restartRequested: options.restartRequested,
		random,
		newApiToken: () => newApiToken(options.randomBytes),
		newInvitationToken: () => newInvitationToken(options.randomBytes),
		secretsKey: config.secretsKey,
		sources: sourcesClientOf({
			fetch: options.sourceFetch,
			setTimer,
			maxArtifactBytes: config.pluginArtifactMaxBytes,
		}),
		execTimer: setTimer,
		isInstanceAdmin,
		presenceIn: realtime.presenceIn,
		logger,
	});
	const dueDeliveries = createEventDelivery({
		sql,
		cancellation,
		events: instance.events,
		hasCoreSchema: instance.hasCoreSchema,
		now,
		newId,
		random,
		handlerTimeout: { ms: config.pluginHookTimeoutMs, setTimer },
		pipeline,
		collabReader: collabReaderOf,
		logger,
	});
	const eventDelivery = EVENT_DELIVERY_OF[config.jobShare.role](() =>
		startPollLoop({
			run: (stopSignal) => dueDeliveries.deliverDue(stopSignal),
			failureMessage: "event delivery failed",
			pollIntervalMs: EVENT_DELIVERY_POLL_INTERVAL_MS,
			setTimer,
			logger,
		}),
	);
	const dueJobs = createJobQueue({
		sql,
		cancellation,
		jobs: instance.jobs,
		share: config.jobShare,
		hasCoreSchema: instance.hasCoreSchema,
		now,
		newId,
		newJobId: newId,
		random,
		runTimeout: { ms: config.pluginHookTimeoutMs, setTimer },
		pipeline,
		logger,
	});
	const jobQueue = startPollLoop({
		run: (stopSignal) => dueJobs.runDue(stopSignal),
		failureMessage: "job queue failed",
		pollIntervalMs: JOB_QUEUE_POLL_INTERVAL_MS,
		setTimer,
		logger,
	});
	const api: HttpApi = {
		authenticate: (token) => authenticateToken(sql, token, now()),
		sessions: await createSessions({
			sql,
			now,
			newId,
			newSessionToken: () => newSessionToken(options.randomBytes),
		}),
		isInstanceAdmin,
		oidc:
			config.oidc === null
				? null
				: {
						provider: connectOidcProvider(config.oidc, {
							fetch: options.oidcFetch,
							timeoutMs: OIDC_PROVIDER_TIMEOUT_MS,
						}),
						newLoginChecks: () => newOidcLoginChecks(options.randomBytes),
					},
		pipeline,
		operations: instance.operations,
		activePlugins: instance.activePlugins,
		pluginClients: options.pluginClients,
		realtime,
	};
	return { api, eventDelivery, jobQueue, realtime };
}
