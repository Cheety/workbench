import { removeRevokedAndExpiredApiTokens } from "./api-token-removal.ts";
import { removeElapsedLoginFailureAudits } from "./audit.ts";
import { removeExpiredIdempotencyKeys } from "./idempotency-keys.ts";
import { removeRedeemedRevokedAndExpiredInvitations } from "./invitations.ts";
import { type RegisteredJob, readJobs } from "./job-registry.ts";
import { removeElapsedLoginThrottles } from "./login-throttle.ts";
import { CORE_OWNER } from "./owner.ts";
import { removeExpiredSessions } from "./sessions.ts";

export class InvalidCoreJobsError extends Error {
	constructor(problems: readonly string[]) {
		super(`the jobs of the core are invalid: ${problems.join("; ")}`);
		this.name = "InvalidCoreJobsError";
	}
}

function readCoreJobs(): readonly RegisteredJob[] {
	const { value, problems } = readJobs(CORE_OWNER, {
		jobs: undefined,
		cronJobs: [
			removeExpiredIdempotencyKeys,
			removeRevokedAndExpiredApiTokens,
			removeExpiredSessions,
			removeElapsedLoginThrottles,
			removeElapsedLoginFailureAudits,
			removeRedeemedRevokedAndExpiredInvitations,
		],
	});
	if (problems.length > 0) throw new InvalidCoreJobsError(problems);
	return value;
}

export const CORE_JOBS: readonly RegisteredJob[] = readCoreJobs();
