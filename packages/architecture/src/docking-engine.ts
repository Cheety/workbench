import { dirname, join, resolve, sep } from "node:path";
import {
	importsIn,
	installedPackageOf,
	packageNameOf,
} from "./plugin-boundaries.ts";
import {
	isInstalledDependency,
	isTestFile,
	SOURCE_FILES,
} from "./source-files.ts";

export type DockingEngineImport = {
	readonly file: string;
	readonly importPath: string;
};

const DOCKING_DIRECTORY = join("core", "src", "client", "docking");

// The tests of the architecture hold imports as text of their fixtures.
const ARCHITECTURE_DIRECTORY = "architecture";

const DOCKING_ENGINE = /^dockview(?:-[\w.-]+)?$/;

export async function findDockingEngineImports(
	packagesDirectory: string,
): Promise<readonly DockingEngineImport[]> {
	const found: DockingEngineImport[] = [];
	for await (const path of SOURCE_FILES.scan(packagesDirectory)) {
		if (
			isInstalledDependency(path) ||
			mayImportDockingEngine(path)
		)
			continue;
		const file = join(packagesDirectory, path);
		for (const { importPath, isPath } of importsIn(
			await Bun.file(file).text(),
		)) {
			const packageName = isPath
				? installedPackageOf(resolve(dirname(file), importPath))
				: packageNameOf(importPath);
			if (packageName !== undefined && DOCKING_ENGINE.test(packageName))
				found.push({ file: path, importPath });
		}
	}
	return found;
}

function mayImportDockingEngine(path: string): boolean {
	return isTestFile(path)
		? path.startsWith(`${ARCHITECTURE_DIRECTORY}${sep}`)
		: path.startsWith(`${DOCKING_DIRECTORY}${sep}`);
}
