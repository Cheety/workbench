import corePackage from "../package.json";

export const WORKBENCH_VERSION: string = corePackage.version;

export function unmetWorkbenchRange(
	range: string,
	workbenchVersion: string,
): string | undefined {
	if (Bun.semver.satisfies(workbenchVersion, range)) return undefined;
	return `needs a workbench in a version matching ${range}, but this instance is ${workbenchVersion}`;
}
