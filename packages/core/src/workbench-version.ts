import corePackage from "../package.json";

/**
 * The version core, SDK and UI appear under together (ADR-0074). The `workbench`
 * range in the manifest of a plugin is checked against it.
 */
export const WORKBENCH_VERSION: string = corePackage.version;

/**
 * Why a plugin with the `workbench` range `range` does not fit an instance in
 * `workbenchVersion`, phrased to follow the name of the plugin; `undefined`
 * when the version satisfies the range.
 */
export function unmetWorkbenchRange(
	range: string,
	workbenchVersion: string,
): string | undefined {
	if (Bun.semver.satisfies(workbenchVersion, range)) return undefined;
	return `needs a workbench in a version matching ${range}, but this instance is ${workbenchVersion}`;
}
