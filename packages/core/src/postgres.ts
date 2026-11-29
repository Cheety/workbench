import { SQL } from "bun";
import type { Secret } from "./config.ts";
import { UNKNOWN_FAILURE_REASON } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import type { Logger } from "./logger.ts";

export type DatabaseStatus =
	| { readonly reachable: true }
	| { readonly reachable: false; readonly reason: string };

export type DatabaseCheck = (logger: Logger) => Promise<DatabaseStatus>;

const TIMEOUT_REASON = "timeout";

const CONNECTION_TIMEOUT_BEYOND_DEADLINE_S = 5;

export type PostgresCheckOptions = {
	readonly url: Secret;
	readonly timeoutMs: number;
	readonly setTimer: SetTimer;
};

export function createPostgresCheck(
	options: PostgresCheckOptions,
): DatabaseCheck {
	let inFlight: Promise<DatabaseStatus> | undefined;
	return (logger) => {
		inFlight ??= queryOnce(options, logger).finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	};
}

async function queryOnce(
	options: PostgresCheckOptions,
	logger: Logger,
): Promise<DatabaseStatus> {
	const sql = new SQL(options.url.reveal(), {
		max: 1,
		connectionTimeout:
			options.timeoutMs / 1000 + CONNECTION_TIMEOUT_BEYOND_DEADLINE_S,
	});
	const answered = sql`SELECT 1`.then(
		(): DatabaseStatus => ({ reachable: true }),
		(error: unknown): DatabaseStatus => ({
			reachable: false,
			reason: describeFailure(error),
		}),
	);
	const { promise: timedOut, resolve } =
		Promise.withResolvers<DatabaseStatus>();
	const cancelTimer = options.setTimer(
		() => resolve({ reachable: false, reason: TIMEOUT_REASON }),
		options.timeoutMs,
	);
	try {
		return await Promise.race([answered, timedOut]);
	} finally {
		cancelTimer();
		await sql.close({ timeout: 0 }).catch((error: unknown) => {
			logger.warn("closing the readiness connection failed", {
				reason: describeFailure(error),
			});
		});
	}
}

function describeFailure(error: unknown): string {
	if (!(error instanceof SQL.PostgresError)) return UNKNOWN_FAILURE_REASON;
	return error.errno ?? error.code;
}
