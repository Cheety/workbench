import { readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
	findPluginPackages,
	importsIn,
	installedPackageOf,
	isWithin,
	packageNameOf,
} from "./plugin-boundaries.ts";
import { isRecord } from "./record.ts";
import {
	isInstalledDependency,
	isTestFile,
	SOURCE_FILES,
} from "./source-files.ts";

/** A file of a plugin package, relative to the packages directory, and the module path through which it imports the core. */
export type CoreImport = {
	readonly file: string;
	readonly importPath: string;
};

const CORE_PACKAGE = "@workbench/core";

async function findCoreRoot(
	packagesDirectory: string,
): Promise<string | undefined> {
	for (const entry of await readdir(packagesDirectory)) {
		const root = join(packagesDirectory, entry);
		const file = Bun.file(join(root, "package.json"));
		if (!(await file.exists())) continue;
		const packageJson: unknown = await file.json();
		if (isRecord(packageJson) && packageJson.name === CORE_PACKAGE) return root;
	}
	return undefined;
}

function importsCore(
	importPath: string,
	importedFile: string | undefined,
	coreRoot: string | undefined,
): boolean {
	if (importedFile === undefined)
		return packageNameOf(importPath) === CORE_PACKAGE;
	return (
		installedPackageOf(importedFile) === CORE_PACKAGE ||
		(coreRoot !== undefined && isWithin(importedFile, coreRoot))
	);
}

/**
 * Finds every import of the core in the plugin packages under
 * `packagesDirectory`, sorted by file: by package name, by any subpath, by a
 * relative path into the core and by a path through `node_modules`, type-only
 * imports included. Tests and installed dependencies are not searched.
 */
export async function findCoreImports(
	packagesDirectory: string,
): Promise<readonly CoreImport[]> {
	const coreRoot = await findCoreRoot(packagesDirectory);
	const found: CoreImport[] = [];
	for (const plugin of await findPluginPackages(packagesDirectory)) {
		for await (const path of SOURCE_FILES.scan(plugin.root)) {
			if (isInstalledDependency(path) || isTestFile(path)) continue;
			const file = join(plugin.root, path);
			for (const { importPath, isPath } of importsIn(
				await Bun.file(file).text(),
			)) {
				const importedFile = isPath
					? resolve(dirname(file), importPath)
					: undefined;
				if (importsCore(importPath, importedFile, coreRoot))
					found.push({ file: relative(packagesDirectory, file), importPath });
			}
		}
	}
	return found.sort((a, b) => a.file.localeCompare(b.file));
}

/** Names the importing file with its module path and the way a plugin reaches the instance instead. */
export function describeCoreImport({ file, importPath }: CoreImport): string {
	return `${file} imports the core through "${importPath}": a plugin reaches the instance only through @workbench/sdk, which hands it everything the kernel provides; only its tests import @workbench/core/testing`;
}
