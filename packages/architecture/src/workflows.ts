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

export class MalformedWorkflowError extends Error {
	constructor(file: string, problem: string) {
		super(`workflow ${file} is malformed: ${problem}`);
		this.name = "MalformedWorkflowError";
	}
}

type AccessLevel = "read" | "write" | "none";

type Permissions =
	| { readonly grant: "default" | "read-all" | "write-all" }
	| {
			readonly grant: "scopes";
			readonly scopes: ReadonlyMap<string, AccessLevel>;
	  };

type Job = {
	readonly name: string;
	readonly permissions: Permissions;
	readonly needs: readonly string[];
	readonly calledWorkflow: string | undefined;
	readonly stepActions: readonly string[];
};

type Workflow = {
	readonly file: string;
	readonly permissions: Permissions;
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
		if (!grantsNothing(workflow.permissions))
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
		workflows.push(workflowOf(file, parsed));
	}
	return workflows;
}

function workflowOf(file: string, workflow: unknown): Workflow {
	if (!isRecord(workflow))
		throw new MalformedWorkflowError(file, "the workflow is not a mapping");
	const { jobs } = workflow;
	if (!isRecord(jobs))
		throw new MalformedWorkflowError(file, "jobs is not a mapping");
	return {
		file,
		permissions: permissionsOf(file, "the workflow", workflow.permissions),
		jobs: Object.entries(jobs).map(([name, job]) => jobOf(file, name, job)),
	};
}

function jobOf(file: string, name: string, job: unknown): Job {
	if (!isRecord(job))
		throw new MalformedWorkflowError(file, `job ${name} is not a mapping`);
	return {
		name,
		permissions: permissionsOf(file, `job ${name}`, job.permissions),
		needs: needsOf(file, name, job.needs),
		calledWorkflow: optionalStringOf(file, `uses of job ${name}`, job.uses),
		stepActions: stepActionsOf(file, name, job.steps),
	};
}

function needsOf(file: string, job: string, needs: unknown): string[] {
	if (needs === undefined) return [];
	if (typeof needs === "string") return [needs];
	const names = Array.isArray(needs)
		? needs.filter((need): need is string => typeof need === "string")
		: [];
	if (Array.isArray(needs) && names.length === needs.length) return names;
	throw new MalformedWorkflowError(
		file,
		`needs of job ${job} are neither a job name nor a list of job names`,
	);
}

function stepActionsOf(file: string, job: string, steps: unknown): string[] {
	if (steps === undefined) return [];
	if (!Array.isArray(steps))
		throw new MalformedWorkflowError(
			file,
			`steps of job ${job} are not a list`,
		);
	return steps.flatMap((step: unknown, index) => {
		const position = `step ${index + 1} of job ${job}`;
		if (!isRecord(step))
			throw new MalformedWorkflowError(file, `${position} is not a mapping`);
		const action = optionalStringOf(file, `uses of ${position}`, step.uses);
		return action === undefined ? [] : [action];
	});
}

function optionalStringOf(
	file: string,
	field: string,
	value: unknown,
): string | undefined {
	if (value === undefined || typeof value === "string") return value;
	throw new MalformedWorkflowError(file, `${field} is not a string`);
}

function permissionsOf(
	file: string,
	owner: string,
	permissions: unknown,
): Permissions {
	if (permissions === undefined) return { grant: "default" };
	if (permissions === "read-all" || permissions === "write-all")
		return { grant: permissions };
	if (!isRecord(permissions)) throw unknownGrantError(file, owner);
	const scopes = new Map<string, AccessLevel>();
	for (const [scope, level] of Object.entries(permissions)) {
		if (!isAccessLevel(level)) throw unknownGrantError(file, owner);
		scopes.set(scope, level);
	}
	return { grant: "scopes", scopes };
}

function unknownGrantError(
	file: string,
	owner: string,
): MalformedWorkflowError {
	return new MalformedWorkflowError(
		file,
		`permissions of ${owner} are not read-all, write-all or a mapping of scopes to read, write or none`,
	);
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

function writesPackages(permissions: Permissions): boolean {
	switch (permissions.grant) {
		case "default":
		case "read-all":
			return false;
		case "write-all":
			return true;
		case "scopes":
			return permissions.scopes.get("packages") === "write";
	}
}

function grantsNothing(permissions: Permissions): boolean {
	switch (permissions.grant) {
		case "default":
		case "read-all":
		case "write-all":
			return false;
		case "scopes":
			return permissions.scopes.size === 0;
	}
}

function isAccessLevel(level: unknown): level is AccessLevel {
	return level === "read" || level === "write" || level === "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
