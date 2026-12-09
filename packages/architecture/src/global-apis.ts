import { join } from "node:path";
import {
	isInstalledDependency,
	isTestFile,
	SOURCE_FILES,
} from "./source-files.ts";

export type GlobalApi = "environment" | "clock" | "randomness" | "timer";

/** Files, relative to the packages directory, that may use each global API. */
export type GlobalApiOwners = Readonly<Record<GlobalApi, readonly string[]>>;

/** A line of a file, relative to the packages directory, that uses a global API. */
export type GlobalApiUse = {
	readonly file: string;
	readonly line: number;
	readonly api: GlobalApi;
};

// The processes the repository starts: the scripts of package.json, the bin of
// the build tool, the release workflow and the shell in the browser. They
// build clocks and randomness and hand them to everything they start.
const ENTRY_POINTS: readonly string[] = [
	"core/src/main.ts",
	"core/src/build-client.ts",
	"core/src/cli.ts",
	"core/src/create-plugin.ts",
	"core/src/create-service-account.ts",
	"core/src/create-user.ts",
	"core/src/dev.ts",
	"core/src/link-oidc-identity.ts",
	"core/src/write-openapi.ts",
	"core/src/client/start-shell.tsx",
	"build/src/cli.ts",
	"build/src/release/check-dependencies.ts",
	"build/src/release/check-install.ts",
	"build/src/release/pack.ts",
];

export const GLOBAL_API_OWNERS: GlobalApiOwners = {
	environment: [
		"core/src/config.ts",
		"core/src/testing/postgres.ts",
		// Reads the registry token of the release workflow, which runs outside
		// any instance and so outside config.ts.
		"build/src/release/check-dependencies.ts",
		// Hands the environment of the release workflow to the child processes
		// of the install check, which runs outside any instance.
		"build/src/release/check-install.ts",
	],
	clock: ENTRY_POINTS,
	randomness: [
		...ENTRY_POINTS,
		// Names each fresh test database at random so that tests running at the
		// same time against one server never share a database.
		"core/src/testing/postgres.ts",
	],
	// A timer is its own global API rather than part of the clock: a deadline
	// comes in as a SetTimer that a test fires at will, and setSystemTimer is
	// the one SetTimer on the system timer that the entry points hand in.
	timer: ["core/src/hook-timeout.ts"],
};

// The patterns match comments and strings too, except a string that starts with
// `process.env`, which names the expression (a bundler `define` key) instead
// of reading it. A global reached through an alias escapes them, and so does
// a function imported from node:crypto.
const PATTERNS: Readonly<Record<GlobalApi, readonly RegExp[]>> = {
	environment: [
		/(?<![\w$"'`])process\s*(?:\.\s*env|\[\s*["'`]env["'`]\s*\])(?![\w$])/,
		/(?<![\w$])Bun\s*\.\s*env(?![\w$])/,
		/(?<![\w$])import\s*\.\s*meta\s*\.\s*env(?![\w$])/,
	],
	clock: [
		/(?<![\w$])new\s+Date\b(?!\s*\((?!\s*\)))/,
		/(?<![\w$])Date\s*\.\s*now(?![\w$])/,
		/(?<![\w$.]|new\s+)Date\s*\(/,
	],
	randomness: [
		/(?<![\w$])Math\s*\.\s*random(?![\w$])/,
		/(?<![\w$])crypto\s*\.\s*(?:randomUUID|getRandomValues)(?![\w$])/,
		/(?<![\w$])Bun\s*\.\s*randomUUIDv7(?![\w$])/,
	],
	timer: [/(?<![\w$])set(?:Timeout|Interval)(?![\w$])/],
};

function linesUsing(api: GlobalApi, text: string): ReadonlySet<number> {
	const lines = new Set<number>();
	text.split("\n").forEach((line, index) => {
		if (PATTERNS[api].some((pattern) => pattern.test(line)))
			lines.add(index + 1);
	});
	return lines;
}

const API_ORDER: readonly GlobalApi[] = [
	"environment",
	"clock",
	"randomness",
	"timer",
];

const REMEDIES: Readonly<Record<GlobalApi, string>> = {
	environment:
		"reads the environment: read configuration through core/src/config.ts, in tests through core/src/testing/postgres.ts",
	clock:
		"reads the clock: take the clock as a parameter from the entry point, as core/src/main.ts does",
	randomness:
		"draws randomness: take randomness and new IDs as parameters from the entry point, as core/src/main.ts does",
	timer:
		"sets a timer: take a SetTimer as a parameter, which the entry point fills with setSystemTimer from core/src/hook-timeout.ts",
};

/**
 * Finds every line of a source file under `packagesDirectory` that uses a
 * global API its file does not own, sorted by file and line. Tests and
 * installed dependencies are not searched.
 */
export async function findGlobalApiUses(
	packagesDirectory: string,
	owners: GlobalApiOwners,
): Promise<readonly GlobalApiUse[]> {
	const uses: GlobalApiUse[] = [];
	for await (const file of SOURCE_FILES.scan(packagesDirectory)) {
		if (isInstalledDependency(file) || isTestFile(file)) continue;
		const text = await Bun.file(join(packagesDirectory, file)).text();
		for (const api of API_ORDER) {
			if (owners[api].includes(file)) continue;
			for (const line of linesUsing(api, text)) uses.push({ file, line, api });
		}
	}
	return uses.sort(
		(a, b) =>
			a.file.localeCompare(b.file) ||
			a.line - b.line ||
			API_ORDER.indexOf(a.api) - API_ORDER.indexOf(b.api),
	);
}

/** Names the file and line of a use and the path its global API takes instead. */
export function describeGlobalApiUse({
	file,
	line,
	api,
}: GlobalApiUse): string {
	return `${file}:${line} ${REMEDIES[api]}`;
}
