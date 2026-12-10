import { join } from "node:path";
import {
	isInstalledDependency,
	isTestFile,
	SOURCE_FILES,
} from "./source-files.ts";

// In the order in which the uses on one line are reported.
const GLOBAL_APIS = ["environment", "clock", "randomness", "timer"] as const;

export type GlobalApi = (typeof GLOBAL_APIS)[number];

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

// The functions of node:crypto that draw randomness. Its other functions are
// deterministic (createHash, timingSafeEqual) or take their randomness as an
// argument, as createCipheriv takes its nonce.
const NODE_CRYPTO_RANDOM_FUNCTIONS = [
	"randomBytes",
	"randomUUID",
	"randomInt",
	"randomFill",
	"randomFillSync",
	"getRandomValues",
	"generateKey",
	"generateKeySync",
	"generateKeyPair",
	"generateKeyPairSync",
	"generatePrime",
	"generatePrimeSync",
] as const;

const NODE_CRYPTO = `["'](?:node:)?crypto["']`;

const NODE_CRYPTO_RANDOM_FUNCTION = String.raw`(?:${NODE_CRYPTO_RANDOM_FUNCTIONS.join("|")})(?![\w$])`;

// The patterns match comments and strings too, except a string that starts with
// `process.env`, which names the expression (a bundler `define` key) instead
// of reading it. A global reached through an alias escapes them.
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
		new RegExp(
			String.raw`(?<![\w$.])require\s*\(\s*${NODE_CRYPTO}\s*\)\s*\.\s*${NODE_CRYPTO_RANDOM_FUNCTION}`,
		),
	],
	timer: [/(?<![\w$])set(?:Timeout|Interval)(?![\w$])/],
};

// The bindings of a static import or re-export, of `require` and of a dynamic
// import naming node:crypto, across lines if need be. A name the file imports
// from node:crypto is an ordinary identifier, which a local function or a
// parameter may share, so the scan looks at what the file imports instead of
// at its calls. A function rebound from the module (`const { randomBytes } =
// nodeCrypto`) or reached through a computed member escapes it.
const NODE_CRYPTO_IMPORTS: readonly RegExp[] = [
	new RegExp(
		String.raw`(?<![\w$.])(?:import|export)\s+(?!type\s)([^;"'\`()=]*?)\s*from\s*${NODE_CRYPTO}`,
		"dg",
	),
	new RegExp(
		String.raw`(?<![\w$.])(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(?:await\s+)?(?:require|import)\s*\(\s*${NODE_CRYPTO}\s*\)`,
		"dg",
	),
];

// An imported name follows `{` or `,`. Of `type x` this sees `type`, which
// leaves a type-only name out, and of `x as y` it sees `x`, the name that
// node:crypto exports.
const NAMED_BINDING = /(?<=[{,]\s*)[\w$]+/g;

// The default or namespace binding, or the binding of the whole module.
const MODULE_BINDING = /^[\w$]+|(?<=\*\s*as\s+)[\w$]+/g;

const RANDOM_FUNCTION_NAMES: ReadonlySet<string> = new Set(
	NODE_CRYPTO_RANDOM_FUNCTIONS,
);

function lineAt(text: string, index: number): number {
	return text.slice(0, index).split("\n").length;
}

function linesDrawingFromNodeCrypto(text: string): readonly number[] {
	const lines: number[] = [];
	const modules: string[] = [];
	for (const pattern of NODE_CRYPTO_IMPORTS) {
		for (const match of text.matchAll(pattern)) {
			const bindings = match[1];
			const start = match.indices?.[1]?.[0];
			if (bindings === undefined || start === undefined) continue;
			for (const named of bindings.matchAll(NAMED_BINDING))
				if (RANDOM_FUNCTION_NAMES.has(named[0]))
					lines.push(lineAt(text, start + named.index));
			for (const module of bindings.matchAll(MODULE_BINDING))
				modules.push(module[0]);
		}
	}
	const memberPatterns = modules.map(
		(module) =>
			new RegExp(
				String.raw`(?<![\w$.])${module.replaceAll("$", "\\$")}\s*\.\s*${NODE_CRYPTO_RANDOM_FUNCTION}`,
			),
	);
	text.split("\n").forEach((line, index) => {
		if (memberPatterns.some((pattern) => pattern.test(line)))
			lines.push(index + 1);
	});
	return lines;
}

// Finders that read the whole file, for uses that span lines or depend on an
// import elsewhere in the file.
const FILE_FINDERS: Readonly<
	Record<GlobalApi, readonly ((text: string) => readonly number[])[]>
> = {
	environment: [],
	clock: [],
	randomness: [linesDrawingFromNodeCrypto],
	timer: [],
};

function linesUsing(api: GlobalApi, text: string): ReadonlySet<number> {
	const lines = new Set<number>();
	text.split("\n").forEach((line, index) => {
		if (PATTERNS[api].some((pattern) => pattern.test(line)))
			lines.add(index + 1);
	});
	for (const find of FILE_FINDERS[api])
		for (const line of find(text)) lines.add(line);
	return lines;
}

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
		for (const api of GLOBAL_APIS) {
			if (owners[api].includes(file)) continue;
			for (const line of linesUsing(api, text)) uses.push({ file, line, api });
		}
	}
	return uses.sort(
		(a, b) =>
			a.file.localeCompare(b.file) ||
			a.line - b.line ||
			GLOBAL_APIS.indexOf(a.api) - GLOBAL_APIS.indexOf(b.api),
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
