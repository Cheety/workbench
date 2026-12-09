import corePackage from "../package.json";

/**
 * The version core, SDK and UI appear under together (ADR-0074). The `workbench`
 * range in the manifest of a plugin is checked against it.
 */
export const WORKBENCH_VERSION: string = corePackage.version;
