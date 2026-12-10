import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isTestFile } from "./source-files.ts";
import {
	describeTypeCheckDirective,
	findTypeCheckDirectives,
	TYPE_TESTS,
} from "./type-check-directives.ts";

// The fixtures put the directives into comments by interpolation, so that this
// file itself never holds a comment that starts with one, and the scan of the
// repository, which includes tests, finds nothing here.
const EXPECT_ERROR = "@ts-expect-error";
const IGNORE = "@ts-ignore";
const NOCHECK = "@ts-nocheck";

const TYPE_TEST = "sdk/src/catalog.test.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("directives that switch off the type check", () => {
	test.each([
		["core/src/jobs.ts", `// ${EXPECT_ERROR} the driver types are wrong`],
		["core/src/jobs.ts", `//${EXPECT_ERROR} the driver types are wrong`],
		["core/src/jobs.ts", `/// ${EXPECT_ERROR} the driver types are wrong`],
		["core/src/jobs.ts", `/* ${EXPECT_ERROR} the driver types are wrong */`],
		["core/src/jobs.ts", `run(job); // ${EXPECT_ERROR} wrong driver types`],
		["core/src/jobs.test.ts", `// ${EXPECT_ERROR} the fake lacks a field`],
		["core/src/client/board.tsx", `{/* ${EXPECT_ERROR} unknown prop */}`],
		["build/src/cli.mjs", `// ${EXPECT_ERROR} untyped module`],
	])("are found outside the type tests in %s: %s", async (file, comment) => {
		const packages = await packagesDirectoryWith({
			[file]: `// heading\n${comment}\n`,
		});

		expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([
			{ file, line: 2, problem: "outside_type_test" },
		]);
	});

	test("are found on the line of the directive in a block comment", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": `/*\n * ${EXPECT_ERROR} wrong driver types\n */`,
		});

		expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([
			{ file: "core/src/jobs.ts", line: 2, problem: "outside_type_test" },
		]);
	});

	test.each([
		[`// ${IGNORE} the driver types are wrong`],
		[`/* ${IGNORE} the driver types are wrong */`],
		[`// ${NOCHECK}`],
		[`// ${NOCHECK} generated`],
	])(
		"are found in a type test too when they skip the check instead of expecting an error: %s",
		async (comment) => {
			const packages = await packagesDirectoryWith({
				"core/src/jobs.ts": comment,
				[TYPE_TEST]: comment,
			});

			expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([
				{ file: "core/src/jobs.ts", line: 1, problem: "check_skipped" },
				{ file: TYPE_TEST, line: 1, problem: "check_skipped" },
			]);
		},
	);

	test.each([
		[`// ${EXPECT_ERROR}`],
		[`// ${EXPECT_ERROR} `],
		[`/* ${EXPECT_ERROR} */`],
		[`{/* ${EXPECT_ERROR} */}`],
		[`// ${EXPECT_ERROR}: `],
	])(
		"are found in a type test when they name no expected error: %s",
		async (comment) => {
			const packages = await packagesDirectoryWith({
				[TYPE_TEST]: `${comment}\ndefinePlugin({});`,
			});

			expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([
				{ file: TYPE_TEST, line: 1, problem: "expected_error_unnamed" },
			]);
		},
	);

	test.each([
		[`// ${EXPECT_ERROR} the code of the views is missing`],
		[`// ${EXPECT_ERROR}: the code of the views is missing`],
		[`/* ${EXPECT_ERROR} the code of the views is missing */`],
	])(
		"are not found in a type test when they name the expected error: %s",
		async (comment) => {
			const packages = await packagesDirectoryWith({
				[TYPE_TEST]: `${comment}\ndefinePlugin({});`,
			});

			expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([]);
		},
	);

	test.each([
		[`const directive = "${EXPECT_ERROR}";`],
		[`// TypeScript reads a comment that starts with ${EXPECT_ERROR}.`],
		[`const hint = "use ${IGNORE} nowhere";`],
		[`// ${EXPECT_ERROR}s are counted by the architecture test`],
		["// @ts-check"],
	])("are not found where no comment starts with one: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": source,
		});

		expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([]);
	});

	test("are not searched in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"core/node_modules/zod/index.js": `// ${IGNORE} vendored`,
		});

		expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([]);
	});

	test("are sorted by file and line", async () => {
		const directive = `// ${EXPECT_ERROR} wrong driver types`;
		const packages = await packagesDirectoryWith({
			"ui/src/button.tsx": directive,
			"core/src/jobs.ts": `${directive}\nconst a = 1;\n// ${IGNORE} x`,
		});

		expect(await findTypeCheckDirectives(packages, [TYPE_TEST])).toEqual([
			{ file: "core/src/jobs.ts", line: 1, problem: "outside_type_test" },
			{ file: "core/src/jobs.ts", line: 3, problem: "check_skipped" },
			{ file: "ui/src/button.tsx", line: 1, problem: "outside_type_test" },
		]);
	});

	test.each([
		[
			"outside_type_test",
			"core/src/jobs.ts:4 expects a type error outside a type test: fix the types so that the line compiles, narrowing an unknown value instead of silencing the check (docs/coding_standards.md); a test of what must not compile is named in TYPE_TESTS of packages/architecture/src/type-check-directives.ts with its reason",
		],
		[
			"check_skipped",
			`core/src/jobs.ts:4 skips the type check: fix the types so that the line compiles; a type test asserts a compile error with ${EXPECT_ERROR} and the error it expects, which fails once the error is gone`,
		],
		[
			"expected_error_unnamed",
			`core/src/jobs.ts:4 expects a type error without naming it: say after ${EXPECT_ERROR} which error the line must raise, so that a reader can tell it from an accidental one`,
		],
	] as const)(
		"are described with their place and the way to fix a directive that is %s",
		(problem, description) => {
			expect(
				describeTypeCheckDirective({
					file: "core/src/jobs.ts",
					line: 4,
					problem,
				}),
			).toBe(description);
		},
	);
});

describe("the packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("expect type errors only in their type tests, each with the error named, and skip the type check nowhere", async () => {
		expect(
			(await findTypeCheckDirectives(packages, TYPE_TESTS)).map(
				describeTypeCheckDirective,
			),
		).toEqual([]);
	});

	test.each(TYPE_TESTS.map((file) => [file]))(
		"still expect a type error in the type test %s",
		async (file) => {
			expect(isTestFile(file)).toBe(true);
			expect(await findTypeCheckDirectives(packages, [])).toContainEqual({
				file,
				line: expect.any(Number),
				problem: "outside_type_test",
			});
		},
	);
});
