import { join } from "node:path";

export type WorkflowJobRef = { readonly file: string; readonly job: string };

export type WorkflowViolation =
	| (WorkflowJobRef & {
			readonly reason: "unpinned_action";
			readonly uses: string;
	  })
	| { readonly file: string; readonly reason: "workflow_permissions_granted" }
	| (WorkflowJobRef & {
			readonly reason:
				| "package_write_outside_release"
				| "publication_without_ci";
	  });

export class MalformedWorkflowError extends Error {
	readonly file: string;

	constructor(file: string, problem: string) {
		super(`workflow ${file} is malformed: ${problem}`);
		this.name = "MalformedWorkflowError";
		this.file = file;
	}
}

type AccessLevel = "read" | "write" | "none";

type TokenPermissions =
	| { readonly grant: "default" | "read-all" | "write-all" }
	| {
			readonly grant: "scopes";
			readonly scopes: ReadonlyMap<string, AccessLevel>;
	  };

type WorkflowJob = {
	readonly name: string;
	readonly permissions: TokenPermissions;
	readonly needs: readonly string[];
	readonly calledWorkflow: string | undefined;
	readonly uses: readonly string[];
};

type Workflow = {
	readonly file: string;
	readonly permissions: TokenPermissions;
	readonly jobs: readonly WorkflowJob[];
};

type Place = { readonly file: string; readonly within: string };

const WORKFLOW_FILES = new Bun.Glob("*.{yml,yaml}");
const PINNED_ACTION = /^[^@\s]+@[0-9a-f]{40}$/;
const PUBLISHING_JOB: WorkflowJobRef = { file: "release.yml", job: "release" };
const CI_WORKFLOW = "./.github/workflows/ci.yml";

export async function findWorkflowViolations(
	workflowsDirectory: string,
): Promise<readonly WorkflowViolation[]> {
	const violations: WorkflowViolation[] = [];
	for (const workflow of await readWorkflows(workflowsDirectory)) {
		const { file } = workflow;
		if (!grantsNothing(workflow.permissions))
			violations.push({ file, reason: "workflow_permissions_granted" });
		for (const job of workflow.jobs) {
			for (const uses of job.uses)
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
): Promise<readonly WorkflowJobRef[]> {
	return (await readWorkflows(workflowsDirectory)).flatMap((workflow) =>
		workflow.jobs
			.filter((job) => writesPackages(job.permissions))
			.map((job) => ({ file: workflow.file, job: job.name })),
	);
}

async function readWorkflows(
	workflowsDirectory: string,
): Promise<readonly Workflow[]> {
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
		permissions: permissionsOf(
			{ file, within: "the workflow" },
			workflow.permissions,
		),
		jobs: Object.entries(jobs).map(([name, job]) => jobOf(file, name, job)),
	};
}

function jobOf(file: string, name: string, job: unknown): WorkflowJob {
	if (!isRecord(job))
		throw new MalformedWorkflowError(file, `job ${name} is not a mapping`);
	const place = { file, within: `job ${name}` };
	const calledWorkflow = optionalStringOf(place, "uses", job.uses);
	const stepActions = stepActionsOf(place, job.steps);
	return {
		name,
		permissions: permissionsOf(place, job.permissions),
		needs: needsOf(place, job.needs),
		calledWorkflow,
		uses:
			calledWorkflow === undefined
				? stepActions
				: [calledWorkflow, ...stepActions],
	};
}

function needsOf(place: Place, needs: unknown): readonly string[] {
	if (needs === undefined) return [];
	if (typeof needs === "string") return [needs];
	if (Array.isArray(needs) && needs.every(isString)) return needs;
	throw malformed(
		place,
		"needs",
		"are neither a job name nor a list of job names",
	);
}

function stepActionsOf(place: Place, steps: unknown): readonly string[] {
	if (steps === undefined) return [];
	if (!Array.isArray(steps)) throw malformed(place, "steps", "are not a list");
	return steps.flatMap((step: unknown, index) => {
		const stepPlace = {
			file: place.file,
			within: `step ${index + 1} of ${place.within}`,
		};
		if (!isRecord(step))
			throw new MalformedWorkflowError(
				place.file,
				`${stepPlace.within} is not a mapping`,
			);
		const action = optionalStringOf(stepPlace, "uses", step.uses);
		return action === undefined ? [] : [action];
	});
}

function optionalStringOf(
	place: Place,
	field: string,
	value: unknown,
): string | undefined {
	if (value === undefined || typeof value === "string") return value;
	throw malformed(place, field, "is not a string");
}

function permissionsOf(place: Place, permissions: unknown): TokenPermissions {
	if (permissions === undefined) return { grant: "default" };
	if (permissions === "read-all" || permissions === "write-all")
		return { grant: permissions };
	if (!isRecord(permissions)) throw unknownGrantError(place);
	const scopes = new Map<string, AccessLevel>();
	for (const [scope, level] of Object.entries(permissions)) {
		if (!isAccessLevel(level)) throw unknownGrantError(place);
		scopes.set(scope, level);
	}
	return { grant: "scopes", scopes };
}

function unknownGrantError(place: Place): MalformedWorkflowError {
	return malformed(
		place,
		"permissions",
		"are not read-all, write-all or a mapping of scopes to read, write or none",
	);
}

function malformed(
	place: Place,
	field: string,
	problem: string,
): MalformedWorkflowError {
	return new MalformedWorkflowError(
		place.file,
		`${field} of ${place.within} ${problem}`,
	);
}

function needsCiWorkflow(
	job: WorkflowJob,
	jobs: readonly WorkflowJob[],
): boolean {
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

function writesPackages(permissions: TokenPermissions): boolean {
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

function grantsNothing(permissions: TokenPermissions): boolean {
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

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
