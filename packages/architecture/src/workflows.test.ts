import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findWorkflowViolations, MalformedWorkflowError } from "./workflows.ts";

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
      - uses: ${CHECKOUT}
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
  publish:
    needs: ci
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      packages: write
    steps:
      - uses: ${CHECKOUT}
`);

function edited(fixture: string, search: string, replacement: string): string {
	if (!fixture.includes(search))
		throw new Error(`the fixture does not contain ${search}`);
	return fixture.replace(search, replacement);
}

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
	test("are rejected only where unpinned, next to actions pinned to a full commit SHA or an image digest and actions of this repository", async () => {
		const uses = "actions/cache@v4";
		const workflows = await workflowsDirectoryWith({
			"build.yml": `
on: push
permissions: {}
jobs:
  local:
    uses: ./.github/workflows/ci.yml
  foreign:
    uses: octo/workflows/.github/workflows/build.yml@0123456789abcdef0123456789abcdef01234567
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: ${CHECKOUT}
      - uses: ./.github/actions/setup
      - uses: docker://alpine@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1
      - run: bun run build
      - uses: ${uses}
`,
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "build.yml", job: "build", reason: "unpinned_action", uses },
		]);
	});

	test("are accepted without a pin when a job calls a workflow of this repository", async () => {
		const workflows = await workflowsDirectoryWith({
			"nightly.yml": `
name: nightly
on:
  schedule:
    - cron: "0 3 * * *"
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
		[
			"a container image tag and a shortened digest",
			"docker://alpine:3@sha256:4bcff639",
		],
	])("are rejected when pinned to %s", async (_, uses) => {
		const workflows = await workflowsDirectoryWith({
			"ci.yml": edited(CI, CHECKOUT, uses),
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
			"ci.yml": edited(CI, "permissions: {}", permissions),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "ci.yml", reason: "workflow_permissions_granted" },
		]);
	});
});

describe("the publication of packages", () => {
	test.each(["release.yml", "publish-packages.yml"])(
		"is accepted in any job of %s that needs the ci workflow",
		async (file) => {
			const workflows = await workflowsDirectoryWith({
				[file]: RELEASE_AFTER_CI,
			});

			expect(await findWorkflowViolations(workflows)).toEqual([]);
		},
	);

	test("is rejected in a job of publish-packages.yml that does not need the ci workflow", async () => {
		const workflows = await workflowsDirectoryWith({
			"publish-packages.yml": edited(RELEASE_AFTER_CI, "    needs: ci\n", ""),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{
				file: "publish-packages.yml",
				job: "publish",
				reason: "publication_without_ci",
			},
		]);
	});

	test.each([
		["packages: write", "permissions:\n      packages: write"],
		["id-token: write", "permissions:\n      id-token: write"],
		["every permission", "permissions: write-all"],
	])(
		"is rejected outside release.yml and publish-packages.yml, here by granting %s",
		async (_, permissions) => {
			const workflows = await workflowsDirectoryWith({
				"ci.yml": edited(CI, "permissions:\n      contents: read", permissions),
			});

			expect(await findWorkflowViolations(workflows)).toEqual([
				{
					file: "ci.yml",
					job: "check",
					reason: "publication_outside_release",
				},
			]);
		},
	);

	test.each([
		["packages: write", "packages: write"],
		["id-token: write", "id-token: write"],
	])(
		"is rejected in a job of release.yml granting %s that does not need the ci workflow",
		async (_, permission) => {
			const workflows = await workflowsDirectoryWith({
				"release.yml": edited(
					edited(RELEASE_AFTER_CI, "    needs: ci\n", ""),
					"packages: write",
					permission,
				),
			});

			expect(await findWorkflowViolations(workflows)).toEqual([
				{
					file: "release.yml",
					job: "publish",
					reason: "publication_without_ci",
				},
			]);
		},
	);

	test("is rejected in a job of release.yml that calls the ci workflow itself instead of needing it", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": releaseWith(`
  publish:
    permissions:
      contents: read
      packages: write
    uses: ./.github/workflows/ci.yml
`),
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{ file: "release.yml", job: "publish", reason: "publication_without_ci" },
		]);
	});

	test("is accepted in a job of release.yml that needs the ci workflow through another job", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": `${edited(RELEASE_AFTER_CI, "needs: ci", "needs: [build]")}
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

describe("the condition of a publishing job", () => {
	test.each([
		["always()"],
		[`\${{ always() }}`],
		["!cancelled()"],
		["failure()"],
		["cancelled()"],
		["success() || failure()"],
	])(
		"is rejected when it runs despite a failed need, here %s",
		async (condition) => {
			const workflows = await workflowsDirectoryWith({
				"release.yml": edited(
					RELEASE_AFTER_CI,
					"    needs: ci\n",
					`    needs: ci\n    if: "${condition}"\n`,
				),
			});

			expect(await findWorkflowViolations(workflows)).toEqual([
				{
					file: "release.yml",
					job: "publish",
					reason: "publication_despite_failed_need",
				},
			]);
		},
	);

	test("is rejected on a job that the publishing job needs on its way to the ci workflow", async () => {
		const workflows = await workflowsDirectoryWith({
			"release.yml": `${edited(RELEASE_AFTER_CI, "needs: ci", "needs: [build]")}
  build:
    needs: [ci]
    if: always()
    runs-on: ubuntu-24.04
    steps:
      - run: echo build
`,
		});

		expect(await findWorkflowViolations(workflows)).toEqual([
			{
				file: "release.yml",
				job: "build",
				reason: "publication_despite_failed_need",
			},
		]);
	});

	test.each([["success()"], ["github.ref == 'refs/heads/main'"], ["true"]])(
		"is accepted when it runs only after its needs succeeded, here %s",
		async (condition) => {
			const workflows = await workflowsDirectoryWith({
				"release.yml": `${edited(
					RELEASE_AFTER_CI,
					"    needs: ci\n",
					`    needs: ci\n    if: ${condition}\n`,
				)}
  report:
    needs: [publish]
    if: always()
    runs-on: ubuntu-24.04
    steps:
      - run: echo report
`,
			});

			expect(await findWorkflowViolations(workflows)).toEqual([]);
		},
	);
});

describe("a malformed workflow", () => {
	test.each([
		["it is not a mapping", "- check"],
		["it has no jobs", "on: push\npermissions: {}\n"],
		[
			"a job is not a mapping",
			"on: push\npermissions: {}\njobs:\n  check: bun run check\n",
		],
		[
			"its permissions are no grant GitHub knows",
			edited(CI, "permissions: {}", "permissions: admin"),
		],
		[
			"a job grants a scope an access level GitHub does not know",
			edited(CI, "contents: read", "contents: admin"),
		],
		[
			"the steps of a job are not a list",
			edited(CI, `steps:\n      - uses: ${CHECKOUT}`, "steps: checkout"),
		],
		[
			"a step is not a mapping",
			edited(CI, `- uses: ${CHECKOUT}`, `- ${CHECKOUT}`),
		],
		[
			"a step uses no action name",
			edited(CI, `- uses: ${CHECKOUT}`, "- uses: [checkout]"),
		],
		["a job calls no workflow name", `${CI}  foreign:\n    uses: [build]\n`],
		[
			"a job needs neither a job name nor a list of job names",
			edited(RELEASE_AFTER_CI, "needs: ci", "needs: { job: ci }"),
		],
		[
			"the condition of a job is neither an expression nor a boolean",
			edited(
				RELEASE_AFTER_CI,
				"    needs: ci\n",
				"    needs: ci\n    if: [always]\n",
			),
		],
		[
			"a job needs a list that holds something other than job names",
			edited(RELEASE_AFTER_CI, "needs: ci", "needs: [ci, { job: ci }]"),
		],
	])("is rejected naming its file when %s", async (_, content) => {
		const workflows = await workflowsDirectoryWith({ "broken.yml": content });

		const rejection = await findWorkflowViolations(workflows).catch(
			(error: unknown) => error,
		);

		expect(rejection).toBeInstanceOf(MalformedWorkflowError);
		expect(rejection).toHaveProperty("file", "broken.yml");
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

	test("pin their actions, grant no permission to every job and publish only after the ci workflow", async () => {
		expect(await findWorkflowViolations(workflows)).toEqual([]);
	});
});
