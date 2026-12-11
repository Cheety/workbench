import { defineCronJob } from "@workbench/sdk";
import { MINUTE_MS } from "./durations.ts";

const MOST_REMOVED_PER_RUN = 10_000;

export const removeElapsedLoginFailureAudits = defineCronJob({
	name: "removeElapsedLoginFailureAudits",
	schedule: "*/5 * * * *",
	maxAttempts: 3,
	run: async (_job, ctx) => {
		const elapsedBy = new Date(ctx.now().getTime() - MINUTE_MS);
		await ctx.sql`
			DELETE FROM core.login_failure_audits audited
			USING (
				SELECT user_id, login_failure, minute_started_at
				FROM core.login_failure_audits
				WHERE minute_started_at <= ${elapsedBy}
				ORDER BY minute_started_at
				LIMIT ${MOST_REMOVED_PER_RUN}
				FOR UPDATE SKIP LOCKED
			) elapsed
			WHERE audited.user_id IS NOT DISTINCT FROM elapsed.user_id
				AND audited.login_failure = elapsed.login_failure
				AND audited.minute_started_at = elapsed.minute_started_at`;
	},
});
