import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Actor } from "@workbench/sdk";
import { z } from "zod";
import { actorIdInputSchema } from "./actor-id.ts";
import { MAX_ARTIFACT_ARCHIVE_BYTES } from "./artifact-archive.ts";
import { UNKNOWN_FAILURE_REASON } from "./failure-reason.ts";
import { parseJsonText } from "./json-text.ts";
import { LOG_LEVELS, type LogLevel } from "./logger.ts";
import { isPluginId } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import {
	isSecretsKeyText,
	type RandomBytes,
	SECRETS_KEY_BYTES,
	SecretsKey,
} from "./secrets-key.ts";
import { systemFailureReason } from "./system-error.ts";
import {
	isJobClass,
	JOB_CLASS_EXPECTATION,
	type JobShare,
	PROCESS_ROLES,
} from "./worker-jobs.ts";

const REDACTED = "[redacted]";

export class Secret {
	readonly #value: string;

	constructor(value: string) {
		this.#value = value;
	}

	reveal(): string {
		return this.#value;
	}

	toString(): string {
		return REDACTED;
	}

	toJSON(): string {
		return REDACTED;
	}
}

export type OidcConfig = {
	readonly issuer: string;
	readonly clientId: string;
	readonly clientSecret: Secret;
	readonly redirectUrl: URL;
};

export const OIDC_LOGIN_PATH = "/api/session/oidc";

export const OIDC_CALLBACK_PATH = `${OIDC_LOGIN_PATH}/callback`;

export type BuiltInSourcesConfig = {
	readonly sourcesDirectory: string;
	readonly cacheDirectory: string;
};

export type Config = {
	readonly databaseUrl: Secret;
	readonly secretsKey: SecretsKey;
	readonly port: number;
	readonly logLevel: LogLevel;
	readonly readinessTimeoutMs: number;
	readonly pluginHookTimeoutMs: number;
	readonly pluginArtifactMaxBytes: number;
	readonly instanceAdmins: readonly Actor[];
	readonly oidc: OidcConfig | null;
	readonly clientDirectory: string;
	readonly builtInSources: BuiltInSourcesConfig;
	readonly jobShare: JobShare;
};

export type ClientBuildConfig = {
	readonly clientDirectory: string;
	readonly builtInSourcesDirectory: string;
};

export type ConfigSource = {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly readSecretFile: (path: string) => string;
	/** The source of the nonces that the secrets key of the config seals with. */
	readonly randomBytes: RandomBytes;
};

export type ConfigIssue = {
	readonly variable: string;
	readonly problem: string;
};

export type LoadedConfig =
	| { readonly valid: true; readonly config: Config }
	| { readonly valid: false; readonly issues: readonly ConfigIssue[] };

export type LoadedClientBuildConfig =
	| { readonly valid: true; readonly config: ClientBuildConfig }
	| { readonly valid: false; readonly issues: readonly ConfigIssue[] };

type IntegerRange = { readonly min: number; readonly max: number };

const POSTGRES_SCHEMES = ["postgres", "postgresql"] as const;
const PORT_RANGE: IntegerRange = { min: 0, max: 65_535 };
const DEFAULT_PORT = 3000;
const DEFAULT_LOG_LEVEL: LogLevel = "info";
const READINESS_TIMEOUT_MS_RANGE: IntegerRange = { min: 1, max: 60_000 };
const DEFAULT_READINESS_TIMEOUT_MS = 2000;
const PLUGIN_HOOK_TIMEOUT_MS_RANGE: IntegerRange = { min: 1, max: 600_000 };
const DEFAULT_PLUGIN_HOOK_TIMEOUT_MS = 10_000;
const PLUGIN_ARTIFACT_MAX_BYTES_RANGE: IntegerRange = {
	min: 1,
	max: MAX_ARTIFACT_ARCHIVE_BYTES,
};
const DEFAULT_PLUGIN_ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_OIDC_CLIENT_ID_LENGTH = 255;
const MAX_OIDC_ISSUER_LENGTH = 2048;
const ABSOLUTE_PATH_EXPECTATION = "must be an absolute path";
const DIST_DIRECTORY = join(import.meta.dir, "..", "..", "..", "dist");
const DEFAULT_CLIENT_DIRECTORY = join(DIST_DIRECTORY, "client");
const DEFAULT_BUILT_IN_SOURCES_DIRECTORY = join(DIST_DIRECTORY, "sources");
const DEFAULT_PLUGIN_CACHE_DIRECTORY = join(DIST_DIRECTORY, "plugin-cache");

function isPostgresUrl(value: string): boolean {
	if (!URL.canParse(value)) return false;
	const { protocol, hostname } = new URL(value);
	return (
		POSTGRES_SCHEMES.some((scheme) => protocol === `${scheme}:`) &&
		hostname !== ""
	);
}

const DECIMAL_INTEGER = /^(0|[1-9][0-9]*)$/;

function isHttpsUrl(value: string): boolean {
	if (!URL.canParse(value)) return false;
	const { protocol, hostname, search, hash } = new URL(value);
	return (
		protocol === "https:" && hostname !== "" && search === "" && hash === ""
	);
}

function isOidcRedirectUrl(value: string): boolean {
	return isHttpsUrl(value) && new URL(value).pathname === OIDC_CALLBACK_PATH;
}

function integerIn(range: IntegerRange) {
	return z
		.string()
		.regex(DECIMAL_INTEGER)
		.transform(Number)
		.pipe(z.number().min(range.min).max(range.max));
}

function integerExpectation(range: IntegerRange): string {
	return `must be a decimal integer between ${range.min} and ${range.max}`;
}

function commaList() {
	return z
		.string()
		.transform((value) =>
			value.trim() === "" ? [] : value.split(",").map((item) => item.trim()),
		);
}

const actorIds = commaList().pipe(z.array(actorIdInputSchema));

function absolutePath(fallback: string) {
	return z
		.string()
		.refine((path) => isAbsolute(path))
		.default(fallback);
}

const clientDirectory = absolutePath(DEFAULT_CLIENT_DIRECTORY);

const builtInSourcesDirectory = absolutePath(
	DEFAULT_BUILT_IN_SOURCES_DIRECTORY,
);

const schema = z.object({
	DATABASE_URL: z.string().refine(isPostgresUrl),
	SECRETS_KEY: z.string().refine(isSecretsKeyText),
	PORT: integerIn(PORT_RANGE).default(DEFAULT_PORT),
	LOG_LEVEL: z.enum(LOG_LEVELS).default(DEFAULT_LOG_LEVEL),
	READINESS_TIMEOUT_MS: integerIn(READINESS_TIMEOUT_MS_RANGE).default(
		DEFAULT_READINESS_TIMEOUT_MS,
	),
	PLUGIN_HOOK_TIMEOUT_MS: integerIn(PLUGIN_HOOK_TIMEOUT_MS_RANGE).default(
		DEFAULT_PLUGIN_HOOK_TIMEOUT_MS,
	),
	PLUGIN_ARTIFACT_MAX_BYTES: integerIn(PLUGIN_ARTIFACT_MAX_BYTES_RANGE).default(
		DEFAULT_PLUGIN_ARTIFACT_MAX_BYTES,
	),
	INSTANCE_ADMIN_SERVICE_ACCOUNTS: actorIds.default([]),
	INSTANCE_ADMIN_USERS: actorIds.default([]),
	OIDC_ISSUER: z
		.string()
		.max(MAX_OIDC_ISSUER_LENGTH)
		.refine(isHttpsUrl)
		.optional(),
	OIDC_CLIENT_ID: z.string().max(MAX_OIDC_CLIENT_ID_LENGTH).optional(),
	OIDC_CLIENT_SECRET: z.string().optional(),
	OIDC_REDIRECT_URL: z.string().refine(isOidcRedirectUrl).optional(),
	CLIENT_DIRECTORY: clientDirectory,
	BUILT_IN_SOURCES_DIRECTORY: builtInSourcesDirectory,
	PLUGIN_CACHE_DIRECTORY: absolutePath(DEFAULT_PLUGIN_CACHE_DIRECTORY),
	PROCESS_ROLE: z.enum(PROCESS_ROLES).default("main"),
	WORKER_JOB_CLASSES: commaList()
		.pipe(z.array(z.string().refine(isJobClass)))
		.default([]),
	WORKER_PLUGINS: commaList()
		.pipe(z.array(z.string().refine(isPluginId)))
		.default([]),
});

const OIDC_VARIABLES = [
	"OIDC_ISSUER",
	"OIDC_CLIENT_ID",
	"OIDC_CLIENT_SECRET",
	"OIDC_REDIRECT_URL",
] as const;

const INCOMPLETE_OIDC_PROBLEM = "is required when another OIDC variable is set";

type Variable = keyof z.input<typeof schema>;

const EXPECTATIONS: Record<Variable, string> = {
	DATABASE_URL: `must be a ${POSTGRES_SCHEMES.map((scheme) => `${scheme}://`).join(" or ")} URL with a host`,
	SECRETS_KEY: `must be ${SECRETS_KEY_BYTES} random bytes in base64, such as the output of openssl rand -base64 ${SECRETS_KEY_BYTES}`,
	PORT: integerExpectation(PORT_RANGE),
	LOG_LEVEL: `must be one of ${LOG_LEVELS.join(", ")}`,
	READINESS_TIMEOUT_MS: integerExpectation(READINESS_TIMEOUT_MS_RANGE),
	PLUGIN_HOOK_TIMEOUT_MS: integerExpectation(PLUGIN_HOOK_TIMEOUT_MS_RANGE),
	PLUGIN_ARTIFACT_MAX_BYTES: integerExpectation(
		PLUGIN_ARTIFACT_MAX_BYTES_RANGE,
	),
	INSTANCE_ADMIN_SERVICE_ACCOUNTS:
		"must be a comma-separated list of service account IDs (UUIDs)",
	INSTANCE_ADMIN_USERS: "must be a comma-separated list of user IDs (UUIDs)",
	OIDC_ISSUER: `must be an https:// URL with a host and without query or fragment, with at most ${MAX_OIDC_ISSUER_LENGTH} characters`,
	OIDC_CLIENT_ID: `must have at most ${MAX_OIDC_CLIENT_ID_LENGTH} characters`,
	OIDC_CLIENT_SECRET: "must be the client secret of the OIDC provider",
	OIDC_REDIRECT_URL: `must be an https:// URL with a host and the path ${OIDC_CALLBACK_PATH}, without query or fragment`,
	CLIENT_DIRECTORY: ABSOLUTE_PATH_EXPECTATION,
	BUILT_IN_SOURCES_DIRECTORY: ABSOLUTE_PATH_EXPECTATION,
	PLUGIN_CACHE_DIRECTORY: ABSOLUTE_PATH_EXPECTATION,
	PROCESS_ROLE: `must be one of ${PROCESS_ROLES.join(", ")}`,
	WORKER_JOB_CLASSES: `must be a comma-separated list of Job-Klassen, each ${JOB_CLASS_EXPECTATION}`,
	WORKER_PLUGINS: `must be a comma-separated list of plugin IDs, such as ${quote("acme/gallery")}`,
};

type ValueOrigin = "variable" | "secretFile";

const MISSING_PROBLEMS: Record<ValueOrigin, string> = {
	variable: "is required",
	secretFile: "names an empty file",
};

type ResolvedValue = {
	readonly origin: ValueOrigin;
	readonly reportedAs: string;
	readonly value: string | undefined;
	readonly expectation: string;
};

function readVariable(
	source: Pick<ConfigSource, "env">,
	variable: string,
): string | undefined {
	const value = source.env[variable];
	return value === undefined || value === "" ? undefined : value;
}

function resolvePlain(source: ConfigSource, variable: Variable): ResolvedValue {
	return {
		origin: "variable",
		reportedAs: variable,
		value: readVariable(source, variable),
		expectation: EXPECTATIONS[variable],
	};
}

function resolveSecret(
	source: ConfigSource,
	variable: Variable,
): ResolvedValue | ConfigIssue {
	const fileVariable = `${variable}_FILE`;
	const path = readVariable(source, fileVariable);
	if (path === undefined) return resolvePlain(source, variable);
	if (readVariable(source, variable) !== undefined) {
		return {
			variable: fileVariable,
			problem: `must not be set together with ${variable}`,
		};
	}
	try {
		const content = source.readSecretFile(path).trim();
		return {
			origin: "secretFile",
			reportedAs: fileVariable,
			value: content === "" ? undefined : content,
			expectation: EXPECTATIONS[variable],
		};
	} catch (error) {
		return {
			variable: fileVariable,
			problem: `names a file that cannot be read (${systemFailureReason(error)})`,
		};
	}
}

function resolveVariables(
	source: ConfigSource,
): Record<Variable, ResolvedValue | ConfigIssue> {
	return {
		DATABASE_URL: resolveSecret(source, "DATABASE_URL"),
		SECRETS_KEY: resolveSecret(source, "SECRETS_KEY"),
		PORT: resolvePlain(source, "PORT"),
		LOG_LEVEL: resolvePlain(source, "LOG_LEVEL"),
		READINESS_TIMEOUT_MS: resolvePlain(source, "READINESS_TIMEOUT_MS"),
		PLUGIN_HOOK_TIMEOUT_MS: resolvePlain(source, "PLUGIN_HOOK_TIMEOUT_MS"),
		PLUGIN_ARTIFACT_MAX_BYTES: resolvePlain(
			source,
			"PLUGIN_ARTIFACT_MAX_BYTES",
		),
		INSTANCE_ADMIN_SERVICE_ACCOUNTS: resolvePlain(
			source,
			"INSTANCE_ADMIN_SERVICE_ACCOUNTS",
		),
		INSTANCE_ADMIN_USERS: resolvePlain(source, "INSTANCE_ADMIN_USERS"),
		OIDC_ISSUER: resolvePlain(source, "OIDC_ISSUER"),
		OIDC_CLIENT_ID: resolvePlain(source, "OIDC_CLIENT_ID"),
		OIDC_CLIENT_SECRET: resolveSecret(source, "OIDC_CLIENT_SECRET"),
		OIDC_REDIRECT_URL: resolvePlain(source, "OIDC_REDIRECT_URL"),
		CLIENT_DIRECTORY: resolvePlain(source, "CLIENT_DIRECTORY"),
		BUILT_IN_SOURCES_DIRECTORY: resolvePlain(
			source,
			"BUILT_IN_SOURCES_DIRECTORY",
		),
		PLUGIN_CACHE_DIRECTORY: resolvePlain(source, "PLUGIN_CACHE_DIRECTORY"),
		PROCESS_ROLE: resolvePlain(source, "PROCESS_ROLE"),
		WORKER_JOB_CLASSES: resolvePlain(source, "WORKER_JOB_CLASSES"),
		WORKER_PLUGINS: resolvePlain(source, "WORKER_PLUGINS"),
	};
}

function isIssue(
	resolved: ResolvedValue | ConfigIssue,
): resolved is ConfigIssue {
	return "problem" in resolved;
}

function incompleteOidcIssues(
	variables: Record<Variable, ResolvedValue | ConfigIssue>,
): ConfigIssue[] {
	const missing = OIDC_VARIABLES.flatMap((variable) => {
		const given = variables[variable];
		return isIssue(given) || given.value !== undefined ? [] : [given];
	});
	if (missing.length === 0 || missing.length === OIDC_VARIABLES.length)
		return [];
	return missing.map((given) => ({
		variable: given.reportedAs,
		problem: INCOMPLETE_OIDC_PROBLEM,
	}));
}

const IDLE_WORKER_PROBLEM =
	"or WORKER_PLUGINS is required when PROCESS_ROLE is worker";

function idleWorkerIssues(
	parsed: z.output<typeof schema> | undefined,
): ConfigIssue[] {
	if (parsed === undefined || parsed.PROCESS_ROLE !== "worker") return [];
	if (parsed.WORKER_JOB_CLASSES.length > 0 || parsed.WORKER_PLUGINS.length > 0)
		return [];
	return [{ variable: "WORKER_JOB_CLASSES", problem: IDLE_WORKER_PROBLEM }];
}

export function loadConfig(source: ConfigSource): LoadedConfig {
	const variables = resolveVariables(source);
	const resolved = Object.entries(variables);
	const parsed = schema.safeParse(
		Object.fromEntries(
			resolved.map(([variable, given]) => [
				variable,
				isIssue(given) ? undefined : given.value,
			]),
		),
	);
	const rejected = new Set(
		parsed.success ? [] : parsed.error.issues.map((issue) => issue.path[0]),
	);
	const issues = resolved.flatMap(([variable, given]): ConfigIssue[] => {
		if (isIssue(given)) return [given];
		if (!rejected.has(variable)) return [];
		return [
			{
				variable: given.reportedAs,
				problem:
					given.value === undefined
						? MISSING_PROBLEMS[given.origin]
						: given.expectation,
			},
		];
	});
	const allIssues = [
		...issues,
		...incompleteOidcIssues(variables),
		...idleWorkerIssues(parsed.success ? parsed.data : undefined),
	];
	if (!parsed.success || allIssues.length > 0)
		return { valid: false, issues: allIssues };
	const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URL } =
		parsed.data;

	return {
		valid: true,
		config: {
			databaseUrl: new Secret(parsed.data.DATABASE_URL),
			secretsKey: SecretsKey.fromBase64(
				parsed.data.SECRETS_KEY,
				source.randomBytes,
			),
			port: parsed.data.PORT,
			logLevel: parsed.data.LOG_LEVEL,
			readinessTimeoutMs: parsed.data.READINESS_TIMEOUT_MS,
			pluginHookTimeoutMs: parsed.data.PLUGIN_HOOK_TIMEOUT_MS,
			pluginArtifactMaxBytes: parsed.data.PLUGIN_ARTIFACT_MAX_BYTES,
			instanceAdmins: [
				...parsed.data.INSTANCE_ADMIN_SERVICE_ACCOUNTS.map(
					(id): Actor => ({ kind: "service_account", id }),
				),
				...parsed.data.INSTANCE_ADMIN_USERS.map(
					(id): Actor => ({ kind: "user", id }),
				),
			],
			oidc:
				OIDC_ISSUER === undefined ||
				OIDC_CLIENT_ID === undefined ||
				OIDC_CLIENT_SECRET === undefined ||
				OIDC_REDIRECT_URL === undefined
					? null
					: {
							issuer: OIDC_ISSUER,
							clientId: OIDC_CLIENT_ID,
							clientSecret: new Secret(OIDC_CLIENT_SECRET),
							redirectUrl: new URL(OIDC_REDIRECT_URL),
						},
			clientDirectory: parsed.data.CLIENT_DIRECTORY,
			builtInSources: {
				sourcesDirectory: parsed.data.BUILT_IN_SOURCES_DIRECTORY,
				cacheDirectory: parsed.data.PLUGIN_CACHE_DIRECTORY,
			},
			jobShare: {
				role: parsed.data.PROCESS_ROLE,
				workerJobs: {
					jobClasses: parsed.data.WORKER_JOB_CLASSES,
					plugins: parsed.data.WORKER_PLUGINS,
				},
			},
		},
	};
}

export function loadConfigFromEnvironment(
	randomBytes: RandomBytes,
): LoadedConfig {
	return loadConfig({
		env: process.env,
		readSecretFile: (path) => readFileSync(path, "utf8"),
		randomBytes,
	});
}

const CLIENT_BUILD_VARIABLES = [
	"CLIENT_DIRECTORY",
	"BUILT_IN_SOURCES_DIRECTORY",
] as const satisfies readonly Variable[];

export function loadClientBuildConfig(
	source: Pick<ConfigSource, "env">,
): LoadedClientBuildConfig {
	const parsed = z
		.object({
			CLIENT_DIRECTORY: clientDirectory,
			BUILT_IN_SOURCES_DIRECTORY: builtInSourcesDirectory,
		})
		.safeParse({
			CLIENT_DIRECTORY: readVariable(source, "CLIENT_DIRECTORY"),
			BUILT_IN_SOURCES_DIRECTORY: readVariable(
				source,
				"BUILT_IN_SOURCES_DIRECTORY",
			),
		});
	if (!parsed.success) {
		const invalid = new Set(parsed.error.issues.map(({ path }) => path[0]));
		return {
			valid: false,
			issues: CLIENT_BUILD_VARIABLES.filter((variable) =>
				invalid.has(variable),
			).map((variable) => ({ variable, problem: EXPECTATIONS[variable] })),
		};
	}
	return {
		valid: true,
		config: {
			clientDirectory: parsed.data.CLIENT_DIRECTORY,
			builtInSourcesDirectory: parsed.data.BUILT_IN_SOURCES_DIRECTORY,
		},
	};
}

export function loadClientBuildConfigFromEnvironment(): LoadedClientBuildConfig {
	return loadClientBuildConfig({ env: process.env });
}

export type CliConfig = {
	readonly instanceUrl: URL;
	readonly token: Secret;
};

export type CliConfigFileContent =
	| { readonly found: "text"; readonly text: string }
	| { readonly found: "missing" }
	| { readonly found: "unreadable" };

export type CliConfigSource = {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly readFile: (path: string) => CliConfigFileContent;
};

export type CliConfigIssue = {
	readonly subject: string;
	readonly problem: string;
};

export type LoadedCliConfig =
	| { readonly valid: true; readonly config: CliConfig }
	| { readonly valid: false; readonly issues: readonly CliConfigIssue[] };

const CLI_CONFIG_FILE = join("workbench", "cli.json");

const INSTANCE_SCHEMES = ["http", "https"] as const;

const MISSING_FILE_REASON = "ENOENT";

const BEARER_TOKEN = /^[!-~]+$/;

const cliConfigFile = z
	.object({ url: z.string().optional(), token: z.string().optional() })
	.strict();

type CliConfigFile = z.infer<typeof cliConfigFile>;

type FoundCliConfigFile = {
	readonly path: string | undefined;
	readonly content: CliConfigFile;
};

type CliConfigFileRead =
	| { readonly read: true; readonly file: FoundCliConfigFile }
	| { readonly read: false; readonly issue: CliConfigIssue };

type Resolved<Value> =
	| { readonly ok: true; readonly value: Value }
	| { readonly ok: false; readonly issue: CliConfigIssue };

type CliValue = {
	readonly value: string;
	readonly reportedAs: string;
};

function isInstanceUrl(value: string): boolean {
	if (!URL.canParse(value)) return false;
	const { protocol, hostname } = new URL(value);
	return (
		INSTANCE_SCHEMES.some((scheme) => protocol === `${scheme}:`) &&
		hostname !== ""
	);
}

function defaultCliConfigPath(source: CliConfigSource): string | undefined {
	const configHome = readVariable(source, "XDG_CONFIG_HOME");
	if (configHome !== undefined) return join(configHome, CLI_CONFIG_FILE);
	const home = readVariable(source, "HOME");
	if (home === undefined) return undefined;
	return join(home, ".config", CLI_CONFIG_FILE);
}

function readCliConfigFile(source: CliConfigSource): CliConfigFileRead {
	const chosen = readVariable(source, "WORKBENCH_CONFIG");
	const path = chosen ?? defaultCliConfigPath(source);
	if (path === undefined) return { read: true, file: { path, content: {} } };
	const content = source.readFile(path);
	switch (content.found) {
		case "missing":
			return chosen === undefined
				? { read: true, file: { path, content: {} } }
				: {
						read: false,
						issue: {
							subject: "WORKBENCH_CONFIG",
							problem: "names a file that does not exist",
						},
					};
		case "unreadable":
			return {
				read: false,
				issue: { subject: path, problem: "cannot be read" },
			};
		case "text":
			return parsedCliConfigFile(path, content.text);
	}
}

function parsedCliConfigFile(path: string, text: string): CliConfigFileRead {
	const json = parseJsonText(text);
	const parsed = cliConfigFile.safeParse(json.parsed ? json.value : undefined);
	if (!parsed.success)
		return {
			read: false,
			issue: {
				subject: path,
				problem:
					"must be a JSON object with no other fields than the strings url and token",
			},
		};
	return { read: true, file: { path, content: parsed.data } };
}

function resolveCliValue(
	source: CliConfigSource,
	variable: string,
	file: FoundCliConfigFile,
	field: keyof CliConfigFile,
): Resolved<CliValue> {
	const fromEnvironment = readVariable(source, variable);
	if (fromEnvironment !== undefined)
		return {
			ok: true,
			value: { value: fromEnvironment, reportedAs: variable },
		};
	const fromFile = file.content[field];
	if (fromFile !== undefined && fromFile !== "")
		return {
			ok: true,
			value: { value: fromFile, reportedAs: `${field} in ${file.path}` },
		};
	const alternative =
		file.path === undefined ? "" : `, or ${field} in ${file.path}`;
	return {
		ok: false,
		issue: { subject: `${variable}${alternative}`, problem: "is required" },
	};
}

function instanceUrlOf(resolved: Resolved<CliValue>): Resolved<URL> {
	if (!resolved.ok) return resolved;
	const { value, reportedAs } = resolved.value;
	if (!isInstanceUrl(value))
		return {
			ok: false,
			issue: {
				subject: reportedAs,
				problem: `must be a ${INSTANCE_SCHEMES.map((scheme) => `${scheme}://`).join(" or ")} URL with a host`,
			},
		};
	return { ok: true, value: new URL(value) };
}

function tokenOf(resolved: Resolved<CliValue>): Resolved<Secret> {
	if (!resolved.ok) return resolved;
	const { value, reportedAs } = resolved.value;
	if (!BEARER_TOKEN.test(value))
		return {
			ok: false,
			issue: {
				subject: reportedAs,
				problem: "must consist of visible ASCII characters only",
			},
		};
	return { ok: true, value: new Secret(value) };
}

export function loadCliConfig(source: CliConfigSource): LoadedCliConfig {
	const configFile = readCliConfigFile(source);
	if (!configFile.read) return { valid: false, issues: [configFile.issue] };
	const { file } = configFile;
	const instanceUrl = instanceUrlOf(
		resolveCliValue(source, "WORKBENCH_URL", file, "url"),
	);
	const token = tokenOf(
		resolveCliValue(source, "WORKBENCH_TOKEN", file, "token"),
	);
	if (!instanceUrl.ok || !token.ok)
		return {
			valid: false,
			issues: [instanceUrl, token].flatMap((resolved) =>
				resolved.ok ? [] : [resolved.issue],
			),
		};
	return {
		valid: true,
		config: { instanceUrl: instanceUrl.value, token: token.value },
	};
}

export function loadCliConfigFromEnvironment(): LoadedCliConfig {
	return loadCliConfig({ env: process.env, readFile: readCliConfigFileText });
}

function readCliConfigFileText(path: string): CliConfigFileContent {
	try {
		return { found: "text", text: readFileSync(path, "utf8") };
	} catch (error) {
		const reason = systemFailureReason(error);
		if (reason === UNKNOWN_FAILURE_REASON) throw error;
		return reason === MISSING_FILE_REASON
			? { found: "missing" }
			: { found: "unreadable" };
	}
}
