import { join } from "node:path";

export type JobRef = { readonly file: string; readonly job: string };

export type WorkflowViolation =
	| (JobRef & { readonly reason: "unpinned_action"; readonly uses: string })
	| { readonly file: string; readonly reason: "workflow_permissions_granted" }
	| (JobRef & {
			readonly reason:
				| "package_write_outside_release"
				| "publication_without_ci";
	  });

type Job = {
	readonly name: string;
	readonly permissions: unknown;
	readonly needs: readonly string[];
	readonly calledWorkflow: string | undefined;
	readonly stepActions: readonly string[];
};

type Workflow = {
	readonly file: string;
	readonly permissions: unknown;
	readonly jobs: readonly Job[];
};

const WORKFLOW_FILES = new Bun.Glob("*.{yml,yaml}");
const PINNED_ACTION = /^[^@\s]+@[0-9a-f]{40}$/;
const PUBLISHING_JOB: JobRef = { file: "release.yml", job: "release" };
const CI_WORKFLOW = "./.github/workflows/ci.yml";

export async function findWorkflowViolations(
	workflowsDirectory: string,
): Promise<WorkflowViolation[]> {
	const violations: WorkflowViolation[] = [];
	for (const workflow of await readWorkflows(workflowsDirectory)) {
		const { file } = workflow;
		if (!isEmptyObject(workflow.permissions))
			violations.push({ file, reason: "workflow_permissions_granted" });
		for (const job of workflow.jobs) {
			for (const uses of referencesOf(job))
				if (!uses.startsWith("./") && !PINNED_ACTION.test(uses))
					violations.push({
						file,
						job: job.name,
						reason: "unpinned_action",
						uses,
					});
			if (!writesPackages(job.permissions)) continue;
			if (file !== PUBLISHING_JOB.file || job.name !== PUBLISHING_JOB.job)
				violations.push({
					file,
					job: job.name,
					reason: "package_write_outside_release",
				});
			else if (!needsCiWorkflow(job, workflow.jobs))
				violations.push({
					file,
					job: job.name,
					reason: "publication_without_ci",
				});
		}
	}
	return violations;
}

export async function findPublishingJobs(
	workflowsDirectory: string,
): Promise<JobRef[]> {
	return (await readWorkflows(workflowsDirectory)).flatMap((workflow) =>
		workflow.jobs
			.filter((job) => writesPackages(job.permissions))
			.map((job) => ({ file: workflow.file, job: job.name })),
	);
}

async function readWorkflows(workflowsDirectory: string): Promise<Workflow[]> {
	const workflows: Workflow[] = [];
	for (const file of [...WORKFLOW_FILES.scanSync(workflowsDirectory)].sort()) {
		const parsed: unknown = Bun.YAML.parse(
			await Bun.file(join(workflowsDirectory, file)).text(),
		);
		if (!isRecord(parsed)) continue;
		const jobs = isRecord(parsed.jobs) ? parsed.jobs : {};
		workflows.push({
			file,
			permissions: parsed.permissions,
			jobs: Object.entries(jobs).map(([name, job]) => jobOf(name, job)),
		});
	}
	return workflows;
}

function jobOf(name: string, job: unknown): Job {
	if (!isRecord(job))
		return {
			name,
			permissions: undefined,
			needs: [],
			calledWorkflow: undefined,
			stepActions: [],
		};
	const steps = Array.isArray(job.steps) ? job.steps : [];
	return {
		name,
		permissions: job.permissions,
		needs: stringsOf(job.needs),
		calledWorkflow: typeof job.uses === "string" ? job.uses : undefined,
		stepActions: steps.flatMap((step) =>
			isRecord(step) && typeof step.uses === "string" ? [step.uses] : [],
		),
	};
}

function referencesOf(job: Job): readonly string[] {
	return job.calledWorkflow === undefined
		? job.stepActions
		: [job.calledWorkflow, ...job.stepActions];
}

function needsCiWorkflow(job: Job, jobs: readonly Job[]): boolean {
	const byName = new Map(jobs.map((other) => [other.name, other]));
	const visited = new Set<string>();
	const pending = [...job.needs];
	for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
		if (visited.has(name)) continue;
		visited.add(name);
		const needed = byName.get(name);
		if (needed === undefined) continue;
		if (needed.calledWorkflow === CI_WORKFLOW) return true;
		pending.push(...needed.needs);
	}
	return false;
}

function writesPackages(permissions: unknown): boolean {
	if (permissions === "write-all") return true;
	return isRecord(permissions) && permissions.packages === "write";
}

function stringsOf(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

function isEmptyObject(value: unknown): boolean {
	return isRecord(value) && Object.keys(value).length === 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
