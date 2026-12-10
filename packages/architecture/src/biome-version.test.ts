import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type BiomePinViolation,
	describeBiomePinViolation,
	findBiomePinViolations,
} from "./biome-version.ts";

function rootPackageRequiring(version: string): unknown {
	return {
		devDependencies: { typescript: "7.0.2", "@biomejs/biome": version },
	};
}

function biomeConfigWithSchema(schema: string): unknown {
	return { $schema: schema, formatter: { enabled: true } };
}

const SCHEMA_2_6_9 = "https://biomejs.dev/schemas/2.6.9/schema.json";

describe("the version of Biome", () => {
	test.each([["2.6.9"], ["3.0.0-beta.1"]])(
		"is accepted when pinned to %s and equal to the version of the schema",
		(version) => {
			const violations = findBiomePinViolations(
				rootPackageRequiring(version),
				biomeConfigWithSchema(
					`https://biomejs.dev/schemas/${version}/schema.json`,
				),
			);

			expect(violations).toEqual([]);
		},
	);

	test.each([
		["^2.6.9"],
		["~2.6.9"],
		[">=2.6.9"],
		["2.6.x"],
		["2.x"],
		["*"],
		["latest"],
		["=2.6.9"],
		["v2.6.9"],
		["2.6.9 || 2.7.0"],
		["npm:@biomejs/biome@2.6.9"],
	])(
		"is rejected when the dependency names %s instead of an exact version",
		(version) => {
			const violations = findBiomePinViolations(
				rootPackageRequiring(version),
				biomeConfigWithSchema(SCHEMA_2_6_9),
			);

			expect(violations).toEqual([{ reason: "unpinned_dependency", version }]);
		},
	);

	test.each([["2.6.8"], ["2.7.0"]])(
		"is rejected when pinned to %s but the schema names 2.6.9",
		(version) => {
			const violations = findBiomePinViolations(
				rootPackageRequiring(version),
				biomeConfigWithSchema(SCHEMA_2_6_9),
			);

			expect(violations).toEqual([
				{ reason: "schema_mismatch", version, schemaVersion: "2.6.9" },
			]);
		},
	);

	test.each([
		["no devDependencies", {}],
		[
			"devDependencies without Biome",
			{ devDependencies: { typescript: "7.0.2" } },
		],
		[
			"a version that is no string",
			{ devDependencies: { "@biomejs/biome": 2 } },
		],
		[
			"Biome only among the dependencies",
			{ dependencies: { "@biomejs/biome": "2.6.9" } },
		],
	])("is rejected when the root package has %s", (_, rootPackage) => {
		const violations = findBiomePinViolations(
			rootPackage,
			biomeConfigWithSchema(SCHEMA_2_6_9),
		);

		expect(violations).toEqual([{ reason: "missing_dependency" }]);
	});

	test.each([
		["no $schema", { formatter: { enabled: true } }],
		[
			"the unversioned schema",
			biomeConfigWithSchema("https://biomejs.dev/schema.json"),
		],
		[
			"the schema of the installed package",
			biomeConfigWithSchema(
				"./node_modules/@biomejs/biome/configuration_schema.json",
			),
		],
		[
			"a schema on another host",
			biomeConfigWithSchema("https://example.com/schemas/2.6.9/schema.json"),
		],
	])("is rejected when biome.json names %s", (_, biomeConfig) => {
		const violations = findBiomePinViolations(
			rootPackageRequiring("2.6.9"),
			biomeConfig,
		);

		expect(violations).toEqual([{ reason: "unversioned_schema" }]);
	});

	test("is rejected for both a range and a missing schema at once", () => {
		const violations = findBiomePinViolations(
			rootPackageRequiring("^2.6.9"),
			{},
		);

		expect(violations).toEqual([
			{ reason: "unpinned_dependency", version: "^2.6.9" },
			{ reason: "unversioned_schema" },
		]);
	});

	test.each([
		[
			{ reason: "missing_dependency" },
			"package.json names no @biomejs/biome among its devDependencies: add it, pinned to the exact version that the $schema in biome.json names",
		],
		[
			{ reason: "unpinned_dependency", version: "^2.6.9" },
			'package.json requires @biomejs/biome "^2.6.9", which is no exact version: pin it to the exact version that the $schema in biome.json names',
		],
		[
			{ reason: "unversioned_schema" },
			"biome.json names no versioned $schema: set it to https://biomejs.dev/schemas/<version>/schema.json with the exact version of @biomejs/biome in package.json",
		],
		[
			{ reason: "schema_mismatch", version: "2.7.0", schemaVersion: "2.6.9" },
			"package.json pins @biomejs/biome 2.7.0, but the $schema in biome.json names 2.6.9: update both together in a commit of its own, run bunx biome migrate --write and check the nursery rules in the changelog (docs/coding_standards.md)",
		],
	] as const satisfies readonly (readonly [BiomePinViolation, string])[])(
		"is described with the fix: %o",
		(violation, description) => {
			expect(describeBiomePinViolation(violation)).toBe(description);
		},
	);
});

describe("the root of this repository", () => {
	const root = join(import.meta.dir, "..", "..", "..");

	test("pins Biome to the version of the schema in biome.json", async () => {
		const violations = findBiomePinViolations(
			await Bun.file(join(root, "package.json")).json(),
			await Bun.file(join(root, "biome.json")).json(),
		);

		expect(violations.map(describeBiomePinViolation)).toEqual([]);
	});
});
