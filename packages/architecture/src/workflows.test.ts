import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	findPublishingJobs,
	findWorkflowViolations,
	MalformedWorkflowError,
} from "./workflows.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";

const CI = `
name: ci
on: [pull_request, workflow_call]
permissions: {}
jobs:
  check:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    steps:
      - uses: ${CHECKOUT} # v7.0.1
`;

function releaseWith(release: string): string {
	return `
name: release
on: push
permissions: {}
jobs:
  ci:
    permissions:
      contents: read
    uses: ./.github/workflows/ci.yml
${release}
`;
}

const RELEASE_AFTER_CI = releaseWith(`
  release:
    needs: ci
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      packages: write
    steps:
      - uses: ${CHECKOUT} # v7.0.1
`);

async function workflowsDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-workflows-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries({ "ci.yml": CI, ...files }))
		await writeFile(join(directory, path), content);
	return directory;
}

describe("the actions of a workflow", () => {
	test("are accepted when pinned to a full commit SHA", async () => {
		const workflows = await workflowsDirectoryWith({});

		expect(await findWorkflowViolations(workflows)).toEqual([]);
	});

	test("are accepted without a pin when a job calls a workflow of this repository", async () => {
		const workflows = await workflowsDirectoryWith({
			"nightly.yml": `
name: nightly
on: schedule
permissions: {}
jobs:
  ci:
    uses: ./.github/workflows/ci.yml
`,
		});

		expect(await findWorkflowViolations(workflows)).toEqual([]);
	});

	test.each([
		["a version tag", "actions/checkout@v7"],
		["a branch", "actions/checkout@main"],
		["a shortened SHA", "actions/checkout@3d3c42e"],
		["no ref", "actions/checkout"],
		["a container image tag", "docker://alpine:3"],
	])("are rejected when pinned to %s", async (_, uses) => {
		const workflows = await workflowsDirectoryWith({
			"ci.yml": CI.replace(CHECKOUT, uses),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "ci.yml", job: "check", reason: "unpinned_action", uses },
		]);
	});

	test("are rejected when a job calls a reusable workflow of another repository by tag", async () => {
		const uses = "octo/workflows/.github/workflows/build.yml@v1";
		const workflows = await workflowsDirectoryWith({
			"ci.yml": `${CI}
  foreign:
    uses: ${uses}
`,
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "ci.yml", job: "foreign", reason: "unpinned_action", uses },
		]);
	});
});

describe("the permissions of a workflow", () => {
	test.each([
		["are missing, so the token gets the default permissions", ""],
		["grant a permission to every job", "permissions:\n  contents: read"],
		["grant every permission to every job", "permissions: write-all"],
	])("are rejected when they %s", async (_, permissions) => {
		const workflows = await workflowsDirectoryWith({
			"ci.yml": CI.replace("permissions: {}", permissions),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "ci.yml", reason: "workflow_permissions_granted" },
		]);
	});
});

describe("the publication of packages", () => {
	test("is found in the release job that needs the ci workflow", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": RELEASE_AFTER_CI,
		});

		expect(await findPublishingJobs(workflows)).toEqual([
			{ file: "release.yml", job: "release" },
		]);
	});

	test.each([
		["packages: write", "permissions:\n      packages: write"],
		["every permission", "permissions: write-all"],
	])(
		"is rejected outside the release job, here by granting %s",
		async (_, permissions) => {
			const workflows = await workflowsDirectoryWith({
				"ci.yml": CI.replace("permissions:\n      contents: read", permissions),
			});

			expect(await findWorkflowViolations(workflows)).toEqual([
				{
					file: "ci.yml",
					job: "check",
					reason: "package_write_outside_release",
				},
			]);
		},
	);

	test("is rejected in a release job that does not need the ci workflow", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": RELEASE_AFTER_CI.replace("    needs: ci\n", ""),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "release.yml", job: "release", reason: "publication_without_ci" },
		]);
	});

	test("is accepted in a release job that needs the ci workflow through another job", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": `${RELEASE_AFTER_CI.replace("needs: ci", "needs: [build]")}
  build:
    needs: [ci]
    runs-on: ubuntu-24.04
    steps:
      - run: echo build
`,
		});

		expect(await findWorkflowViolations(workflows)).toEqual([]);
	});
});

describe("a malformed workflow", () => {
	test.each([
		["it is not a mapping", "- check", "the workflow is not a mapping"],
		["it has no jobs", "on: push\npermissions: {}\n", "jobs is not a mapping"],
		[
			"a job is not a mapping",
			"on: push\npermissions: {}\njobs:\n  check: bun run check\n",
			"job check is not a mapping",
		],
		[
			"its permissions are no grant GitHub knows",
			CI.replace("permissions: {}", "permissions: admin"),
			"permissions of the workflow are not read-all, write-all or a mapping of scopes to read, write or none",
		],
		[
			"a job grants a scope an access level GitHub does not know",
			CI.replace("contents: read", "contents: admin"),
			"permissions of job check are not read-all, write-all or a mapping of scopes to read, write or none",
		],
		[
			"the steps of a job are not a list",
			CI.replace(
				`steps:\n      - uses: ${CHECKOUT} # v7.0.1`,
				"steps: checkout",
			),
			"steps of job check are not a list",
		],
		[
			"a step is not a mapping",
			CI.replace(`- uses: ${CHECKOUT}`, `- ${CHECKOUT}`),
			"step 1 of job check is not a mapping",
		],
		[
			"a step uses no action name",
			CI.replace(`- uses: ${CHECKOUT} # v7.0.1`, "- uses: [checkout]"),
			"uses of step 1 of job check is not a string",
		],
		[
			"a job calls no workflow name",
			`${CI}  foreign:\n    uses: [build]\n`,
			"uses of job foreign is not a string",
		],
		[
			"a job needs neither a job name nor a list of job names",
			RELEASE_AFTER_CI.replace("needs: ci", "needs: { job: ci }"),
			"needs of job release are neither a job name nor a list of job names",
		],
	])("is rejected when %s", async (_, content, problem) => {
		const workflows = await workflowsDirectoryWith({ "broken.yml": content });

		await expect(findWorkflowViolations(workflows)).rejects.toThrow(
			new MalformedWorkflowError("broken.yml", problem),
		);
	});

	test("is rejected by the search for publishing jobs too", async () => {
		const workflows = await workflowsDirectoryWith({ "broken.yml": "- check" });

		await expect(findPublishingJobs(workflows)).rejects.toThrow(
			new MalformedWorkflowError("broken.yml", "the workflow is not a mapping"),
		);
	});
});

describe("the workflows of this repository", () => {
	const workflows = join(
		import.meta.dir,
		"..",
		"..",
		"..",
		".github",
		"workflows",
	);

	test("publish packages only from the release job", async () => {
		expect(await findPublishingJobs(workflows)).toEqual([
			{ file: "release.yml", job: "release" },
		]);
	});

	test("pin their actions, grant no permission to every job and publish only after the ci workflow", async () => {
		expect(await findWorkflowViolations(workflows)).toEqual([]);
	});
});
