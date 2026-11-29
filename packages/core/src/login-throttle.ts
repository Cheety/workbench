import { defineCronJob } from "@workbench/sdk";
import type { SQL } from "bun";
import { z } from "zod";

export const MOST_FAILED_LOGINS = 5;

export const LOGIN_THROTTLE_WINDOW_MS = 15 * 60 * 1000;

const MOST_REMOVED_PER_RUN = 10_000;

export type LoginAttempt =
	| { readonly allowed: true }
	| { readonly allowed: false; readonly retryAfterMs: number };

function nameHash(name: string): string {
	return new Bun.CryptoHasher("sha256").update(name).digest("hex");
}

function latestStartOfElapsedWindow(now: Date): Date {
	return new Date(now.getTime() - LOGIN_THROTTLE_WINDOW_MS);
}

const reservedRow = z.object({
	window_started_at: z.date(),
	attempts: z.number(),
});

export async function reserveLoginAttempt(
	sql: SQL,
	name: string,
	now: Date,
): Promise<LoginAttempt> {
	const elapsedBy = latestStartOfElapsedWindow(now);
	const [row] = await sql`
		INSERT INTO core.login_throttles AS throttle (name_hash, window_started_at, attempts)
		VALUES (${nameHash(name)}, ${now}, 1)
		ON CONFLICT (name_hash) DO UPDATE SET
			window_started_at = CASE
				WHEN throttle.window_started_at <= ${elapsedBy} THEN EXCLUDED.window_started_at
				ELSE throttle.window_started_at
			END,
			attempts = CASE
				WHEN throttle.window_started_at <= ${elapsedBy} THEN 1
				ELSE LEAST(throttle.attempts + 1, ${MOST_FAILED_LOGINS + 1})
			END
		RETURNING window_started_at, attempts`;
	const reserved = reservedRow.parse(row);
	if (reserved.attempts <= MOST_FAILED_LOGINS) return { allowed: true };
	return {
		allowed: false,
		retryAfterMs:
			reserved.window_started_at.getTime() +
			LOGIN_THROTTLE_WINDOW_MS -
			now.getTime(),
	};
}

export async function forgetFailedLogins(
	sql: SQL,
	name: string,
): Promise<void> {
	await sql`DELETE FROM core.login_throttles WHERE name_hash = ${nameHash(name)}`;
}

export const removeElapsedLoginThrottles = defineCronJob({
	name: "removeElapsedLoginThrottles",
	schedule: "*/5 * * * *",
	maxAttempts: 3,
	run: async (_job, ctx) => {
		const elapsedBy = latestStartOfElapsedWindow(ctx.now());
		await ctx.sql`
			DELETE FROM core.login_throttles
			WHERE name_hash IN (
				SELECT name_hash FROM core.login_throttles
				WHERE window_started_at <= ${elapsedBy}
				ORDER BY window_started_at
				LIMIT ${MOST_REMOVED_PER_RUN}
				FOR UPDATE SKIP LOCKED
			)`;
	},
});
