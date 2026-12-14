/**
 * Verification fixture, not a product plugin: `acme/reports` suggests the Job-Klasse `heavy`, and its one
 * mutation enqueues a job that records the PID of the process that ran it. The worker-job-routing journey
 * reads that row to tell the main process from a Worker-Prozess.
 */
import {
	DATABASE_CAPABILITY,
	defineJob,
	defineOperation,
	definePlugin,
	defineRight,
} from "@workbench/sdk";
import { z } from "zod";

const reportRequest = defineRight({
	name: "acme/reports.report.request",
	defaultRoles: ["owner"],
});

const buildReport = defineJob({
	name: "buildReport",
	payload: z.object({}),
	maxAttempts: 3,
	run: async (job, ctx) => {
		await ctx.sql`
			INSERT INTO reports (id, workspace_id, job_id, built_by_pid, built_at)
			VALUES (${ctx.newId()}, ${job.workspace}, ${job.id}, ${process.pid}, ${ctx.now()})
			ON CONFLICT (job_id) DO NOTHING`;
	},
});

const requestReport = defineOperation({
	name: "requestReport",
	kind: "mutation",
	target: "workspace",
	right: reportRequest.name,
	input: z.object({}),
	output: z.object({}),
	execute: async (_input, ctx) => {
		await ctx.enqueue(buildReport, {});
		return {};
	},
});

export default definePlugin({
	manifest: {
		name: "acme/reports",
		jobClass: "heavy",
		capabilities: [DATABASE_CAPABILITY],
	},
	rights: [reportRequest],
	operations: [requestReport],
	jobs: [buildReport],
});
