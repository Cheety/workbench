import { sep } from "node:path";
import { isInstalledDependency } from "./source-files.ts";

/** A file, relative to the packages directory, and the catch-all name in its path. */
export type CatchAllName = { readonly file: string; readonly name: string };

const ALL_FILES = new Bun.Glob("**/*");

// Names that say where code was put instead of what it is about, so that
// anything fits and the file or directory grows without a boundary.
const CATCH_ALL_NAMES: ReadonlySet<string> = new Set([
	"util",
	"utils",
	"helper",
	"helpers",
	"common",
	"shared",
	"misc",
]);

// A directory is compared by its whole name, a file by its name up to the first
// dot, so that `utils.test.ts` is found and `shared-modules.ts` is not.
function catchAllNameIn(file: string): string | undefined {
	const segments = file.split(sep);
	return segments
		.map((segment, index) =>
			index === segments.length - 1 ? segment.split(".", 1)[0] : segment,
		)
		.find(
			(name) => name !== undefined && CATCH_ALL_NAMES.has(name.toLowerCase()),
		);
}

/**
 * Finds every file under `packagesDirectory` that has a catch-all name itself
 * or lies in a directory that has one, sorted by file. Each file is found once,
 * with the outermost such name of its path. Files of every kind are searched,
 * tests included, installed dependencies are not.
 */
export async function findCatchAllNames(
	packagesDirectory: string,
): Promise<readonly CatchAllName[]> {
	const found: CatchAllName[] = [];
	for await (const file of ALL_FILES.scan(packagesDirectory)) {
		if (isInstalledDependency(file)) continue;
		const name = catchAllNameIn(file);
		if (name !== undefined) found.push({ file, name });
	}
	return found.sort((a, b) => a.file.localeCompare(b.file));
}

/** Names the file with its catch-all name and the way to name it instead. */
export function describeCatchAllName({ file, name }: CatchAllName): string {
	return `${file} is named "${name}", which says nothing about what it holds: name the file or directory after the one concept its code is about, and move code that fits no such name to the file that uses it`;
}
