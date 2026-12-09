import type { JobPlugin, JobRegistry } from "./job-registry.ts";
import { PLUGIN_ID_SEGMENT_PATTERN } from "./plugin-id.ts";

export const PROCESS_ROLES = ["main", "worker"] as const;

export type ProcessRole = (typeof PROCESS_ROLES)[number];

export type WorkerJobs = {
	readonly jobClasses: readonly string[];
	readonly plugins: readonly string[];
};

export const NO_WORKER_JOBS: WorkerJobs = { jobClasses: [], plugins: [] };

export type JobShare = {
	readonly role: ProcessRole;
	readonly workerJobs: WorkerJobs;
};

export const EVERY_JOB: JobShare = {
	role: "main",
	workerJobs: NO_WORKER_JOBS,
};

export const JOB_CLASS_PATTERN = new RegExp(`^${PLUGIN_ID_SEGMENT_PATTERN}$`);

export const MAX_JOB_CLASS_LENGTH = 63;

export const JOB_CLASS_EXPECTATION = `of lowercase letters and digits, single hyphens between them, such as "heavy", with at most ${MAX_JOB_CLASS_LENGTH} characters`;

export function isJobClass(value: unknown): value is string {
	return (
		typeof value === "string" &&
		JOB_CLASS_PATTERN.test(value) &&
		value.length <= MAX_JOB_CLASS_LENGTH
	);
}

function isWorkerJob(workerJobs: WorkerJobs, plugin: JobPlugin | null) {
	if (plugin === null) return false;
	if (workerJobs.plugins.includes(plugin.name)) return true;
	return (
		plugin.jobClass !== null && workerJobs.jobClasses.includes(plugin.jobClass)
	);
}

const TAKES_WORKER_JOBS: Record<ProcessRole, boolean> = {
	main: false,
	worker: true,
};

export function isInShare(share: JobShare, plugin: JobPlugin | null): boolean {
	return (
		isWorkerJob(share.workerJobs, plugin) === TAKES_WORKER_JOBS[share.role]
	);
}

export type TakenJob = {
	readonly name: string;
	readonly version: string | null;
};

const TAKEN_VERSION: Record<
	ProcessRole,
	(plugin: JobPlugin | null) => string | null
> = {
	main: () => null,
	worker: (plugin) => plugin?.version ?? null,
};

export function takenJobsOf(
	jobs: JobRegistry,
	share: JobShare,
): readonly TakenJob[] {
	return jobs.names().flatMap((name) => {
		const plugin = jobs.pluginOf(name);
		if (!isInShare(share, plugin)) return [];
		return [{ name, version: TAKEN_VERSION[share.role](plugin) }];
	});
}
