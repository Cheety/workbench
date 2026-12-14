import type { JobPlugin, JobRegistry } from "./job-registry.ts";
import { PLUGIN_ID_SEGMENT_PATTERN } from "./plugin-id.ts";

/**
 * The role of a process of the instance: the main process serves the API,
 * migrates and takes Snapshots; a Worker-Prozess only runs the jobs the
 * operator gave it.
 */
export const PROCESS_ROLES = ["main", "worker"] as const;

export type ProcessRole = (typeof PROCESS_ROLES)[number];

/**
 * The jobs the operator moves into Worker-Prozesse: every job of `plugins`,
 * and the jobs of every plugin whose manifest suggests one of `jobClasses`
 * unless `mainPlugins` keeps the plugin in the main process. Jobs of the core
 * always stay in the main process. `plugins` and `mainPlugins` never share a
 * plugin ID; the configuration rejects that.
 */
export type WorkerJobs = {
	readonly jobClasses: readonly string[];
	readonly plugins: readonly string[];
	readonly mainPlugins: readonly string[];
};

export const NO_WORKER_JOBS: WorkerJobs = {
	jobClasses: [],
	plugins: [],
	mainPlugins: [],
};

/** The jobs a process takes from the Job-Queue. */
export type JobShare = {
	readonly role: ProcessRole;
	readonly workerJobs: WorkerJobs;
};

/** The share of the single process of an instance without Worker-Prozesse. */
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
	if (workerJobs.mainPlugins.includes(plugin.name)) return false;
	return (
		plugin.jobClass !== null && workerJobs.jobClasses.includes(plugin.jobClass)
	);
}

const TAKES_WORKER_JOBS: Record<ProcessRole, boolean> = {
	main: false,
	worker: true,
};

/** Whether the process with this share runs the job of `plugin`. */
export function isInShare(share: JobShare, plugin: JobPlugin | null): boolean {
	return (
		isWorkerJob(share.workerJobs, plugin) === TAKES_WORKER_JOBS[share.role]
	);
}

/**
 * A job the process takes: its name and the plugin version it must carry,
 * `null` when the process takes it whatever version it carries.
 */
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

/**
 * The jobs of `jobs` the process with this share takes. The main process
 * takes its jobs whatever plugin version they carry; a Worker-Prozess only
 * jobs of the plugin version it loaded.
 */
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
