import { dirname, join, relative, resolve, sep } from "node:path";
import { importsIn, isWithin } from "./plugin-boundaries.ts";
import {
	isInstalledDependency,
	isTestFile,
	SOURCE_FILES,
} from "./source-files.ts";

/** The two sides of the core: the shell in the browser, and the instance that serves it. */
type Side = "shell" | "instance";

/**
 * The files of the core, relative to its `src`, that the other side may
 * import: `instance` names files outside `client/` for the shell, `shell`
 * names files in `client/` for the instance.
 */
export type SharedCoreFiles = Readonly<Record<Side, readonly string[]>>;

export type ShellBoundaryViolation = ImportViolation | UnusedSharedFile;

/** A file, relative to the packages directory, and the module path of its import across the boundary. */
type ImportViolation = {
	readonly rule:
		| "shell_imports_instance"
		| "instance_imports_shell"
		| "shared_file_imports_instance"
		| "shared_file_imports_shell";
	readonly file: string;
	readonly importPath: string;
};

type UnusedSharedFile = {
	readonly rule: "unused_shared_file";
	readonly file: string;
};

// Knowledge both sides hold without any code of one side: names and their
// patterns, wire formats, paths the instance serves and the shell requests.
// Every file imports from the core only files of its own list, so that
// nothing else of one side is loaded or type-checked on the other.
export const SHARED_CORE_FILES: SharedCoreFiles = {
	instance: [
		// Names and their patterns, which both sides check alike.
		"camel-case.ts",
		"command-name.ts",
		"setting-name.ts",
		"owner.ts",
		"plugin-id.ts",
		"schema-name.ts",
		"role-name.ts",
		"quote.ts",
		// Values of the responses the shell parses.
		"audit-subject.ts",
		"effective-level.ts",
		"login-problems.ts",
		"object-title.ts",
		"palette-shortcut.ts",
		// The domain errors operations declare, whose codes the shell words.
		"plugin-problems.ts",
		// The frames of the realtime WebSocket and the Yjs sync both ends speak.
		"realtime-frames.ts",
		"collab-sync.ts",
		// Narrowing of foreign values and the injected timer, without imports.
		"is-record.ts",
		"json-text.ts",
		"hook-timeout.ts",
	],
	shell: [
		// The catalog of a client part, which the instance checks and serves.
		"client/client-catalog.ts",
		// Paths under which the instance serves what the shell requests.
		"client/shell-release.ts",
		"client/docking/popout.ts",
		// What the build of the shell needs to know of it: the modules it
		// shares with client parts and the title of the web app manifest.
		"client/shared-modules.ts",
		"client/messages.ts",
		"client/messages/de.json",
		"client/messages/en.json",
	],
};

const CORE_SOURCES = join("core", "src");

const SHELL_DIRECTORY = "client";

// The test harness starts an instance and builds client parts, so it imports
// both sides like a test.
const TEST_HARNESS_DIRECTORY = "testing";

const OTHER_SIDE: Readonly<Record<Side, Side>> = {
	shell: "instance",
	instance: "shell",
};

const CROSSING_FROM = {
	shell: "shell_imports_instance",
	instance: "instance_imports_shell",
} as const satisfies Record<Side, ImportViolation["rule"]>;

const SHARED_FILE_IMPORT = {
	shell: "shared_file_imports_shell",
	instance: "shared_file_imports_instance",
} as const satisfies Record<Side, ImportViolation["rule"]>;

function sideOf(file: string): Side {
	return isWithin(file, SHELL_DIRECTORY) ? "shell" : "instance";
}

function isChecked(file: string): boolean {
	return (
		!isInstalledDependency(file) &&
		!isTestFile(file) &&
		!isWithin(file, TEST_HARNESS_DIRECTORY)
	);
}

// The files of the core that the file `path` imports by a module path, each
// like `path` relative to `sources`, the sources of the core.
function coreImportsIn(
	sources: string,
	path: string,
	source: string,
): { readonly imported: string; readonly importPath: string }[] {
	return importsIn(source).flatMap(({ importPath, isPath }) => {
		if (!isPath) return [];
		const imported = resolve(sources, dirname(path), importPath);
		return isWithin(imported, sources)
			? [{ imported: relative(sources, imported), importPath }]
			: [];
	});
}

function withForwardSlashes(file: string): string {
	return file.split(sep).join("/");
}

/**
 * Finds every import in the core under `packagesDirectory` that crosses
 * between the shell (`core/src/client`) and the instance (the rest of
 * `core/src`) without a file of `shared` at its end, every import by which a
 * shared file reaches a file of its own side that is not shared, and every
 * shared file that neither the other side nor another shared file imports;
 * sorted by file. Imports are found by a relative or absolute module path,
 * type-only imports included. Tests, the test harness `core/src/testing` and
 * installed dependencies are not searched.
 */
export async function findShellBoundaryViolations(
	packagesDirectory: string,
	shared: SharedCoreFiles,
): Promise<readonly ShellBoundaryViolation[]> {
	const sources = join(packagesDirectory, CORE_SOURCES);
	const sharedFiles: Readonly<Record<Side, ReadonlySet<string>>> = {
		shell: new Set(shared.shell),
		instance: new Set(shared.instance),
	};
	const named = (file: string) => join(CORE_SOURCES, file);
	const used = new Set<string>();
	const found: ShellBoundaryViolation[] = [];
	for await (const path of SOURCE_FILES.scan(sources)) {
		if (!isChecked(path)) continue;
		const file = withForwardSlashes(path);
		const side = sideOf(file);
		const isShared = sharedFiles[side].has(file);
		const source = await Bun.file(join(sources, path)).text();
		for (const { imported, importPath } of coreImportsIn(
			sources,
			path,
			source,
		)) {
			const importedFile = withForwardSlashes(imported);
			const importedSide = sideOf(importedFile);
			if (importedSide === side && !isShared) continue;
			if (sharedFiles[importedSide].has(importedFile)) {
				if (importedFile !== file) used.add(importedFile);
				continue;
			}
			found.push({
				rule:
					importedSide === side
						? SHARED_FILE_IMPORT[side]
						: CROSSING_FROM[side],
				file: named(path),
				importPath,
			});
		}
	}
	for (const file of [...shared.instance, ...shared.shell])
		if (!used.has(file))
			found.push({ rule: "unused_shared_file", file: named(file) });
	return found.sort((a, b) => a.file.localeCompare(b.file));
}

const SHARED_LIST = "packages/architecture/src/shell-boundary.ts";

const DECISION = "ADR-0077";

function describeSharedFileImport(
	side: Side,
	{ file, importPath }: ImportViolation,
): string {
	return `${file} is shared with the ${OTHER_SIDE[side]} and imports "${importPath}", a file of the ${side} that is not: whatever a shared file imports is loaded and type-checked on both sides, so it imports from the core only files that SHARED_CORE_FILES.${side} in ${SHARED_LIST} names; move the part that needs the import out of the shared file (${DECISION})`;
}

/** Names the file with its import and the way both sides share knowledge instead. */
export function describeShellBoundaryViolation(
	violation: ShellBoundaryViolation,
): string {
	switch (violation.rule) {
		case "shell_imports_instance":
			return `${violation.file} imports "${violation.importPath}", a file of the instance: the shell imports from outside client/ only the files that SHARED_CORE_FILES.instance in ${SHARED_LIST} names, and reaches everything else through an operation; knowledge both sides need (a name, a pattern, a schema of the wire) goes into a file of its own that imports nothing of the instance and is then listed there (${DECISION})`;
		case "instance_imports_shell":
			return `${violation.file} imports "${violation.importPath}", a file of the shell: the instance imports from client/ only the files that SHARED_CORE_FILES.shell in ${SHARED_LIST} names; knowledge both sides need (a path, a schema of the wire) goes into a file of its own that imports nothing else of the shell and is then listed there (${DECISION})`;
		case "shared_file_imports_instance":
			return describeSharedFileImport("instance", violation);
		case "shared_file_imports_shell":
			return describeSharedFileImport("shell", violation);
		case "unused_shared_file":
			return `${violation.file} is listed in SHARED_CORE_FILES in ${SHARED_LIST}, but the other side does not import it, neither directly nor through another shared file: remove it from the list, which names only what both sides need (${DECISION})`;
	}
}
