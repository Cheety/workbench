import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

const PACKAGES = new URL("../../", import.meta.url).pathname;

const versioned = z.looseObject({ version: z.string() });

async function versionOf(directory: string): Promise<string> {
	return versioned.parse(
		await Bun.file(`${PACKAGES}${directory}/package.json`).json(),
	).version;
}

describe("the version of the workbench", () => {
	test("is the one version core, SDK and UI appear under", async () => {
		const versions = {
			core: await versionOf("core"),
			sdk: await versionOf("sdk"),
			ui: await versionOf("ui"),
		};

		expect(versions).toEqual({
			core: WORKBENCH_VERSION,
			sdk: WORKBENCH_VERSION,
			ui: WORKBENCH_VERSION,
		});
	});

	test("is a SemVer version the ranges of plugins can be checked against", () => {
		expect(Bun.semver.satisfies(WORKBENCH_VERSION, "*")).toBe(true);
	});
});
