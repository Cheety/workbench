import { removeRevokedAndExpiredApiTokens } from "./api-token-removal.ts";
import { removeElapsedLoginFailureAudits } from "./audit.ts";
import type { EventRegistry } from "./event-registry.ts";
import type { HookTimeout } from "./hook-timeout.ts";
import { removeExpiredIdempotencyKeys } from "./idempotency-keys.ts";
import { removeRedeemedRevokedAndExpiredInvitations } from "./invitations.ts";
import { type RegisteredJob, readJobs } from "./job-registry.ts";
import type { Logger } from "./logger.ts";
import { removeElapsedLoginThrottles } from "./login-throttle.ts";
import { CORE_OWNER } from "./owner.ts";
import { checkForUpdatesJob } from "./plugin-updates.ts";
import { removeExpiredSessions } from "./sessions.ts";
import type { SourcesClient } from "./sources-client.ts";
import { PURGE_LIMITS, purgeElapsedWorkspaces } from "./workspace-purge.ts";

export class InvalidCoreJobsError extends Error {
	constructor(problems: readonly string[]) {
		super(`the jobs of the core are invalid: ${problems.join("; ")}`);
		this.name = "InvalidCoreJobsError";
	}
}

export function coreJobs(
	events: EventRegistry,
	sources: SourcesClient,
	attemptTimeout: HookTimeout,
	logger: Logger,
): readonly RegisteredJob[] {
	const { value, problems } = readJobs(CORE_OWNER, {
		jobs: undefined,
		cronJobs: [
			removeExpiredIdempotencyKeys,
			removeRevokedAndExpiredApiTokens,
			removeExpiredSessions,
			removeElapsedLoginThrottles,
			removeElapsedLoginFailureAudits,
			removeRedeemedRevokedAndExpiredInvitations,
			purgeElapsedWorkspaces({ events, limits: PURGE_LIMITS, logger }),
			checkForUpdatesJob(sources, attemptTimeout, logger),
		],
	});
	if (problems.length > 0) throw new InvalidCoreJobsError(problems);
	return value;
}
