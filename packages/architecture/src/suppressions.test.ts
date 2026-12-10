import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeSuppression, findSuppressions } from "./suppressions.ts";

// The fixtures put the marker into comments by interpolation, so that this
// file itself never holds a comment that starts with it, and the scan of the
// repository, which includes tests, finds nothing here.
const MARKER = "biome-ignore";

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

describe("suppressions of a Biome rule", () => {
	test.each([
		["core/src/jobs.ts", `// ${MARKER} lint/suspicious/noConsole: debugging`],
		["core/src/jobs.ts", `//${MARKER} lint/suspicious/noConsole: debugging`],
		["core/src/jobs.ts", `/* ${MARKER} lint/style/useTemplate: legacy */`],
		["core/src/jobs.ts", `/** ${MARKER} lint/style/useTemplate: legacy */`],
		["core/src/jobs.ts", `// ${MARKER}-all lint/suspicious/noConsole: cli`],
		["core/src/jobs.ts", `// ${MARKER}-start lint/style/useTemplate: old`],
		["core/src/jobs.ts", `// ${MARKER}-end lint/style/useTemplate: old`],
		["core/src/jobs.ts", `const port = 3000; // ${MARKER} format: aligned`],
		["core/src/jobs.test.ts", `// ${MARKER} lint/suspicious/noSkippedTests: x`],
		["core/src/jobs.test.ts", `// ${MARKER} lint/suspicious/noFocusedTests: x`],
		["core/src/build.mjs", `// ${MARKER} lint/suspicious/noConsole: x`],
		[
			"ui/src/theme.css",
			`/* ${MARKER} lint/suspicious/noImportantInKeyframe: x */`,
		],
		["ui/src/page.html", `<!-- ${MARKER} lint/a11y/useAltText: x -->`],
	])("are found in %s: %s", async (file, comment) => {
		const packages = await packagesDirectoryWith({
			[file]: `// heading\n${comment}\n`,
		});

		expect(await findSuppressions(packages)).toEqual([{ file, line: 2 }]);
	});

	test.each([
		[
			"core/src/jobs.ts",
			`/*\n * ${MARKER} lint/style/useTemplate: old\n */`,
			2,
		],
		[
			"core/src/client/board.tsx",
			`const board = (\n\t<div>\n\t\t{/* ${MARKER} lint/a11y/useAltText: x */}\n\t</div>\n);`,
			3,
		],
		["ui/biome-fixture.jsonc", `{\n\t// ${MARKER} format: kept wide\n}`, 2],
	] as const)(
		"are found in %s on the line of the marker: %s",
		async (file, source, line) => {
			const packages = await packagesDirectoryWith({ [file]: source });

			expect(await findSuppressions(packages)).toEqual([{ file, line }]);
		},
	);

	test.each([
		[`const marker = "${MARKER}";`],
		[`// Biome reads a comment that starts with ${MARKER}.`],
		[`const hint = "see ${MARKER} in the Biome docs";`],
	])("are not found where the marker starts no comment: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": source,
		});

		expect(await findSuppressions(packages)).toEqual([]);
	});

	test("are not searched in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"core/node_modules/zod/index.js": `// ${MARKER} lint: vendored`,
		});

		expect(await findSuppressions(packages)).toEqual([]);
	});

	test("are sorted by file and line", async () => {
		const suppression = `// ${MARKER} lint/suspicious/noConsole: x`;
		const packages = await packagesDirectoryWith({
			"ui/src/button.tsx": suppression,
			"core/src/jobs.ts": `${suppression}\nconst a = 1;\n${suppression}`,
		});

		expect(await findSuppressions(packages)).toEqual([
			{ file: "core/src/jobs.ts", line: 1 },
			{ file: "core/src/jobs.ts", line: 3 },
			{ file: "ui/src/button.tsx", line: 1 },
		]);
	});

	test("are described with their place and the way to fix the code instead", () => {
		expect(describeSuppression({ file: "core/src/jobs.ts", line: 4 })).toBe(
			"core/src/jobs.ts:4 silences a Biome rule: fix the code so that the rule passes; if the rule itself is wrong, change it in biome.json in a commit of its own after asking (docs/coding_standards.md)",
		);
	});
});

describe("the packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("silence no Biome rule, in tests neither", async () => {
		expect((await findSuppressions(packages)).map(describeSuppression)).toEqual(
			[],
		);
	});
});
