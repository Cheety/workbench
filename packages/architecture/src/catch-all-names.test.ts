import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeCatchAllName, findCatchAllNames } from "./catch-all-names.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

async function packagesDirectoryWith(
	files: readonly string[],
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const path of files) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), "");
	}
	return directory;
}

describe("catch-all names", () => {
	test.each([
		["core/src/utils.ts", "utils"],
		["core/src/util.ts", "util"],
		["core/src/helpers.ts", "helpers"],
		["core/src/helper.ts", "helper"],
		["core/src/common.ts", "common"],
		["core/src/shared.ts", "shared"],
		["core/src/misc.ts", "misc"],
		["core/src/Utils.ts", "Utils"],
		["core/src/utils.test.ts", "utils"],
		["ui/src/helpers.tsx", "helpers"],
		["ui/src/shared.css", "shared"],
		["core/migrations/common.sql", "common"],
		["core/src/utils/dates.ts", "utils"],
		["core/src/client/shared/button.tsx", "shared"],
		["common/src/dates.ts", "common"],
	])("are found in %s", async (file, name) => {
		const packages = await packagesDirectoryWith([file]);

		expect(await findCatchAllNames(packages)).toEqual([{ file, name }]);
	});

	test.each([
		["core/src/shared-modules.ts"],
		["core/src/commonmark.ts"],
		["core/src/utilization.ts"],
		["core/src/date-utils.ts"],
		["core/src/dates/format.ts"],
	])("are not found in %s, which names what it holds", async (file) => {
		const packages = await packagesDirectoryWith([file]);

		expect(await findCatchAllNames(packages)).toEqual([]);
	});

	test("are not looked for in installed dependencies", async () => {
		const packages = await packagesDirectoryWith([
			"core/node_modules/zod/src/helpers/util.js",
		]);

		expect(await findCatchAllNames(packages)).toEqual([]);
	});

	test("are found once per file, at the outermost catch-all name, sorted by file", async () => {
		const packages = await packagesDirectoryWith([
			"ui/src/helpers.ts",
			"core/src/shared/utils.ts",
		]);

		expect(await findCatchAllNames(packages)).toEqual([
			{ file: "core/src/shared/utils.ts", name: "shared" },
			{ file: "ui/src/helpers.ts", name: "helpers" },
		]);
	});

	test("are described with their file and the way to name it instead", () => {
		expect(
			describeCatchAllName({ file: "core/src/utils/dates.ts", name: "utils" }),
		).toBe(
			'core/src/utils/dates.ts is named "utils", which says nothing about what it holds: name the file or directory after the one concept its code is about, and move code that fits no such name to the file that uses it',
		);
	});
});

describe("the packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("hold no file or directory with a catch-all name", async () => {
		expect(
			(await findCatchAllNames(packages)).map(describeCatchAllName),
		).toEqual([]);
	});
});
