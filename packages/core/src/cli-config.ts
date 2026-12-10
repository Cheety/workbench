import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UNKNOWN_FAILURE_REASON } from "./failure-reason.ts";
import { parseJsonText } from "./json-text.ts";
import { Secret } from "./secret.ts";
import { systemFailureReason } from "./system-error.ts";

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

function readVariable(
	source: CliConfigSource,
	variable: string,
): string | undefined {
	const value = source.env[variable];
	return value === undefined || value === "" ? undefined : value;
}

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

export function readCliConfigFileText(path: string): CliConfigFileContent {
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
