/**
 * Why the Biome of the gate is not the one `biome.json` was written for:
 * `@biomejs/biome` missing from the devDependencies of the root package,
 * required as a range, or pinned to another version than the `$schema` of
 * `biome.json` names, or that `$schema` naming no version at all.
 */
export type BiomePinViolation =
	| { readonly reason: "missing_dependency" }
	| { readonly reason: "unpinned_dependency"; readonly version: string }
	| { readonly reason: "unversioned_schema" }
	| {
			readonly reason: "schema_mismatch";
			readonly version: string;
			readonly schemaVersion: string;
	  };

const BIOME = "@biomejs/biome";

// A version without an operator, wildcard or tag; a prerelease and build
// metadata belong to the version.
const EXACT_VERSION =
	/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const VERSIONED_SCHEMA =
	/^https:\/\/biomejs\.dev\/schemas\/([^/]+)\/schema\.json$/;

/**
 * Checks that the parsed root `package.json` pins Biome to an exact version
 * and that the parsed `biome.json` names the schema of that same version.
 * Nursery rules may change or be renamed between versions of Biome; the pin
 * keeps the gate stable and makes each update deliberate. Values of any other
 * shape count as missing.
 */
export function findBiomePinViolations(
	rootPackage: unknown,
	biomeConfig: unknown,
): readonly BiomePinViolation[] {
	const version = biomeVersionIn(rootPackage);
	const schemaVersion = schemaVersionIn(biomeConfig);
	const violations: BiomePinViolation[] = [];
	if (version === undefined) violations.push({ reason: "missing_dependency" });
	else if (!EXACT_VERSION.test(version))
		violations.push({ reason: "unpinned_dependency", version });
	if (schemaVersion === undefined)
		violations.push({ reason: "unversioned_schema" });
	if (
		violations.length > 0 ||
		version === undefined ||
		schemaVersion === undefined ||
		version === schemaVersion
	)
		return violations;
	return [{ reason: "schema_mismatch", version, schemaVersion }];
}

function biomeVersionIn(rootPackage: unknown): string | undefined {
	if (!isRecord(rootPackage) || !isRecord(rootPackage.devDependencies))
		return undefined;
	const version = rootPackage.devDependencies[BIOME];
	return typeof version === "string" ? version : undefined;
}

function schemaVersionIn(biomeConfig: unknown): string | undefined {
	if (!isRecord(biomeConfig) || typeof biomeConfig.$schema !== "string")
		return undefined;
	return VERSIONED_SCHEMA.exec(biomeConfig.$schema)?.[1];
}

/** Names what is wrong with the pin of Biome and how to fix it. */
export function describeBiomePinViolation(
	violation: BiomePinViolation,
): string {
	switch (violation.reason) {
		case "missing_dependency":
			return `package.json names no ${BIOME} among its devDependencies: add it, pinned to the exact version that the $schema in biome.json names`;
		case "unpinned_dependency":
			return `package.json requires ${BIOME} "${violation.version}", which is no exact version: pin it to the exact version that the $schema in biome.json names`;
		case "unversioned_schema":
			return `biome.json names no versioned $schema: set it to https://biomejs.dev/schemas/<version>/schema.json with the exact version of ${BIOME} in package.json`;
		case "schema_mismatch":
			return `package.json pins ${BIOME} ${violation.version}, but the $schema in biome.json names ${violation.schemaVersion}: update both together in a commit of its own, run bunx biome migrate --write and check the nursery rules in the changelog (docs/coding_standards.md)`;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
