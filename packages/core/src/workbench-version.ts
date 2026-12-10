import corePackage from "../package.json";
import type { SemVerRange } from "./plugin-manifest.ts";

export const WORKBENCH_VERSION: string = corePackage.version;

export function unmetWorkbenchRange(
	range: SemVerRange,
	workbenchVersion: string,
): string | undefined {
	if (Bun.semver.satisfies(workbenchVersion, range)) return undefined;
	return `needs a workbench in a version matching ${range}, but this instance is ${workbenchVersion}`;
}
