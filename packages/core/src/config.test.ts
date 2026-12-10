import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorId } from "@workbench/sdk";
import {
	type CliConfig,
	type CliConfigIssue,
	type CliConfigSource,
	type ClientBuildConfig,
	type Config,
	type ConfigIssue,
	type ConfigSource,
	loadCliConfig,
	loadClientBuildConfig,
	loadConfig,
} from "./config.ts";
import { countingRandomBytes } from "./testing/secrets-key.ts";

const DATABASE_URL =
	"postgres://workbench:s3cr3t-pass@db.internal:5432/workbench";

const SECRETS_KEY = "c2VjcmV0cy1rZXktb2YtdGhpcy10ZXN0LTMyLWJ5dGU=";

const LONGEST_JOB_CLASS = "a".repeat(63);

const ROLE_PROBLEM = "must be one of main, worker";

const JOB_CLASSES_PROBLEM =
	'must be a comma-separated list of Job-Klassen, each of lowercase letters and digits, single hyphens between them, such as "heavy", with at most 63 characters';

const PLUGINS_PROBLEM =
	'must be a comma-separated list of plugin IDs, such as "acme/gallery"';

const SECRETS_KEY_BYTES = Buffer.from(SECRETS_KEY, "base64");

const FIRST_KEY_BYTES = [...SECRETS_KEY_BYTES.subarray(0, 4)];

const KEY_RENDERINGS = [
	["base64", SECRETS_KEY],
	["raw text", SECRETS_KEY_BYTES.toString("latin1")],
	["hex", SECRETS_KEY_BYTES.toString("hex")],
	[
		"spaced hex bytes",
		FIRST_KEY_BYTES.map((byte) => byte.toString(16).padStart(2, "0")).join(" "),
	],
	["decimal bytes", FIRST_KEY_BYTES.join(", ")],
] as const;

const INSPECTED_SUBJECTS = [
	["config", (config: Config) => Bun.inspect(config)],
	["key", (config: Config) => Bun.inspect(config.secretsKey)],
] as const;

const INSPECTION_LEAKS = KEY_RENDERINGS.flatMap(([form, leak]) =>
	INSPECTED_SUBJECTS.map(
		([subject, inspect]) => [form, subject, inspect, leak] as const,
	),
);

function noSecretFiles(): string {
	throw new Error("no secret file expected");
}

function secretFilesOf(
	files: Readonly<Record<string, string>>,
): (path: string) => string {
	return (path) => {
		const text = files[path];
		if (text === undefined) throw new Error(`no secret file at ${path}`);
		return text;
	};
}

type InvalidConfig = { readonly issues: readonly ConfigIssue[] };

function captureInvalidConfig(
	env: Record<string, string | undefined>,
	readSecretFile: (path: string) => string = noSecretFiles,
): InvalidConfig {
	const loaded = loadConfig({
		env,
		readSecretFile,
		randomBytes: countingRandomBytes(),
	});
	if (loaded.valid)
		throw new Error("expected loadConfig to reject the environment");
	return loaded;
}

function validConfig(source: ConfigSource): Config {
	const loaded = loadConfig(source);
	if (!loaded.valid)
		throw new Error(
			`expected loadConfig to accept the environment, not to report ${JSON.stringify(loaded.issues)}`,
		);
	return loaded.config;
}

describe("loadConfig", () => {
	test("returns a typed config with defaults when only the required variable is set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.databaseUrl.reveal()).toBe(DATABASE_URL);
		expect(config.port).toBe(3000);
		expect(config.logLevel).toBe("info");
		expect(config.readinessTimeoutMs).toBe(2000);
	});

	test.each([
		["0", 0, "1", 1],
		["8080", 8080, "1500", 1500],
		["65535", 65535, "60000", 60000],
	])(
		"reads PORT %s as %d and READINESS_TIMEOUT_MS %s as %d",
		(port, expectedPort, timeout, expectedTimeoutMs) => {
			const config = validConfig({
				env: {
					DATABASE_URL,
					SECRETS_KEY,
					PORT: port,
					READINESS_TIMEOUT_MS: timeout,
				},
				randomBytes: countingRandomBytes(),
				readSecretFile: noSecretFiles,
			});

			expect(config.port).toBe(expectedPort);
			expect(config.readinessTimeoutMs).toBe(expectedTimeoutMs);
		},
	);

	test("rejects a missing required variable and names it", () => {
		const error = captureInvalidConfig({});

		expect(error.issues.map((issue) => issue.variable)).toEqual([
			"DATABASE_URL",
			"SECRETS_KEY",
		]);
	});

	test.each([
		["PORT", "70000"],
		["PORT", "http"],
		["PORT", "0x1F90"],
		["PORT", "1e3"],
		["PORT", "80.0"],
		["PORT", "+80"],
		["PORT", "080"],
		["PORT", " 80"],
		["READINESS_TIMEOUT_MS", "0x10"],
		["READINESS_TIMEOUT_MS", "1e3"],
		["READINESS_TIMEOUT_MS", "70000"],
		["LOG_LEVEL", "verbose"],
	])(
		"rejects %s set to %j and names it without echoing the value",
		(variable, value) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				[variable]: value,
			});

			expect(error.issues.map((issue) => issue.variable)).toEqual([variable]);
			expect(JSON.stringify(error.issues)).not.toContain(value);
		},
	);

	test.each([
		["PORT", " "],
		["READINESS_TIMEOUT_MS", " "],
		["READINESS_TIMEOUT_MS", "0"],
	])("rejects %s set to %j and names it", (variable, value) => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			[variable]: value,
		});

		expect(error.issues.map((issue) => issue.variable)).toEqual([variable]);
	});

	test.each([
		"mysql://workbench:s3cr3t-pass@db.internal/workbench",
		"s3cr3t-pass",
		"postgres:s3cr3t-pass",
		"postgres:///s3cr3t-pass",
	])(
		"rejects DATABASE_URL set to %j and names it without echoing its password",
		(value) => {
			const error = captureInvalidConfig({ DATABASE_URL: value, SECRETS_KEY });

			expect(error.issues.map((issue) => issue.variable)).toEqual([
				"DATABASE_URL",
			]);
			expect(JSON.stringify(error.issues)).not.toContain("s3cr3t-pass");
		},
	);

	test("reports every rejected variable at once", () => {
		const error = captureInvalidConfig({ PORT: "-1", LOG_LEVEL: "loud" });

		expect(error.issues.map((issue) => issue.variable).sort()).toEqual([
			"DATABASE_URL",
			"LOG_LEVEL",
			"PORT",
			"SECRETS_KEY",
		]);
	});

	test("treats an empty variable as unset", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, PORT: "", LOG_LEVEL: "" },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.port).toBe(3000);
		expect(config.logLevel).toBe("info");
	});

	test("reads a secret from the file named by its _FILE variable", () => {
		const config = validConfig({
			env: {
				DATABASE_URL_FILE: "/run/secrets/database_url",
				SECRETS_KEY,
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: secretFilesOf({
				"/run/secrets/database_url": `${DATABASE_URL}\n`,
			}),
		});

		expect(config.databaseUrl.reveal()).toBe(DATABASE_URL);
	});

	test("rejects a secret given both directly and as a file", () => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			DATABASE_URL_FILE: "/run/secrets/database_url",
		});

		expect(error.issues).toEqual([
			{
				variable: "DATABASE_URL_FILE",
				problem: "must not be set together with DATABASE_URL",
			},
		]);
	});

	test("rejects an unreadable secret file and names the _FILE variable", () => {
		const error = captureInvalidConfig(
			{ DATABASE_URL_FILE: "/run/secrets/missing", SECRETS_KEY },
			() => {
				throw new Error("ENOENT");
			},
		);

		expect(error.issues).toEqual([
			{
				variable: "DATABASE_URL_FILE",
				problem: expect.stringContaining("names a file that cannot be read"),
			},
		]);
	});

	test.each(["ENOENT", "EACCES"])(
		"names why a secret file cannot be read: %s",
		(code) => {
			const error = captureInvalidConfig(
				{ DATABASE_URL_FILE: "/run/secrets/database_url", SECRETS_KEY },
				() => {
					throw Object.assign(new Error("the file system refused"), { code });
				},
			);

			expect(error.issues).toEqual([
				{
					variable: "DATABASE_URL_FILE",
					problem: `names a file that cannot be read (${code})`,
				},
			]);
		},
	);

	test.each([
		["an empty secret file", "\n", "names an empty file"],
		["an invalid secret file", "s3cr3t-pass\n", "must be a postgres"],
	])(
		"rejects %s under the _FILE variable without echoing its content",
		(_case, content, problem) => {
			const error = captureInvalidConfig(
				{ DATABASE_URL_FILE: "/run/secrets/database_url", SECRETS_KEY },
				() => content,
			);

			expect(error.issues).toEqual([
				{
					variable: "DATABASE_URL_FILE",
					problem: expect.stringContaining(problem),
				},
			]);
			expect(JSON.stringify(error.issues)).not.toContain("s3cr3t-pass");
		},
	);

	test("never exposes a secret through serialization or inspection", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		const rendered = [
			JSON.stringify(config),
			String(config.databaseUrl),
			Bun.inspect(config),
		];

		expect(rendered.join("\n")).not.toContain("s3cr3t-pass");
	});

	test("gives a plugin ten seconds to activate or deactivate unless told otherwise", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.pluginHookTimeoutMs).toBe(10_000);
	});

	test.each([
		["1", 1],
		["600000", 600_000],
	])("reads PLUGIN_HOOK_TIMEOUT_MS %s", (value, expected) => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, PLUGIN_HOOK_TIMEOUT_MS: value },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.pluginHookTimeoutMs).toBe(expected);
	});

	test.each(["0", "600001", "10s", "-1"])(
		"rejects PLUGIN_HOOK_TIMEOUT_MS %s",
		(value) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				PLUGIN_HOOK_TIMEOUT_MS: value,
			});

			expect(error.issues).toEqual([
				{
					variable: "PLUGIN_HOOK_TIMEOUT_MS",
					problem: "must be a decimal integer between 1 and 600000",
				},
			]);
		},
	);

	test("accepts artifacts up to 32 MiB unless told otherwise", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.pluginArtifactMaxBytes).toBe(32 * 1024 * 1024);
	});

	test.each([
		["1", 1],
		["134217728", 128 * 1024 * 1024],
	])("reads PLUGIN_ARTIFACT_MAX_BYTES %s", (value, expected) => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, PLUGIN_ARTIFACT_MAX_BYTES: value },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.pluginArtifactMaxBytes).toBe(expected);
	});

	test.each(["0", "134217729", "32MiB"])(
		"rejects PLUGIN_ARTIFACT_MAX_BYTES %s",
		(value) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				PLUGIN_ARTIFACT_MAX_BYTES: value,
			});

			expect(error.issues).toEqual([
				{
					variable: "PLUGIN_ARTIFACT_MAX_BYTES",
					problem: "must be a decimal integer between 1 and 134217728",
				},
			]);
		},
	);

	test("reads the client bundle from dist/client in the repository when CLIENT_DIRECTORY is not set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.clientDirectory).toBe(
			join(import.meta.dir, "..", "..", "..", "dist", "client"),
		);
	});

	test("reads the client bundle from the absolute path in CLIENT_DIRECTORY", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				CLIENT_DIRECTORY: "/srv/workbench/client",
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.clientDirectory).toBe("/srv/workbench/client");
	});

	test.each(["dist/client", "./client"])(
		"rejects the relative CLIENT_DIRECTORY %s",
		(value) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				CLIENT_DIRECTORY: value,
			});

			expect(error.issues).toEqual([
				{ variable: "CLIENT_DIRECTORY", problem: "must be an absolute path" },
			]);
		},
	);

	test("loads the built-in sources from dist/sources and unpacks them into dist/plugin-cache in the repository when the directories are not set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.builtInSources).toEqual({
			sourcesDirectory: join(
				import.meta.dir,
				"..",
				"..",
				"..",
				"dist",
				"sources",
			),
			cacheDirectory: join(
				import.meta.dir,
				"..",
				"..",
				"..",
				"dist",
				"plugin-cache",
			),
		});
	});

	test("reads the built-in sources and the plugin cache from the absolute paths in BUILT_IN_SOURCES_DIRECTORY and PLUGIN_CACHE_DIRECTORY", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				BUILT_IN_SOURCES_DIRECTORY: "/srv/workbench/sources",
				PLUGIN_CACHE_DIRECTORY: "/tmp/workbench-plugins",
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.builtInSources).toEqual({
			sourcesDirectory: "/srv/workbench/sources",
			cacheDirectory: "/tmp/workbench-plugins",
		});
	});

	test.each(["BUILT_IN_SOURCES_DIRECTORY", "PLUGIN_CACHE_DIRECTORY"])(
		"rejects a relative %s",
		(variable) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				[variable]: "dist/sources",
			});

			expect(error.issues).toEqual([
				{ variable, problem: "must be an absolute path" },
			]);
		},
	);

	test("ignores PLUGINS, since the database marks which plugins are active", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, PLUGINS: "workbench/reference,,Acme" },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config).not.toHaveProperty("enabledPlugins");
	});

	test("names no instance admin when INSTANCE_ADMIN_SERVICE_ACCOUNTS is not set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.instanceAdmins).toEqual([]);
	});

	test.each([
		["empty", ""],
		["blank", "  "],
	])(
		"names no instance admin when INSTANCE_ADMIN_SERVICE_ACCOUNTS is %s",
		(_case, value) => {
			const config = validConfig({
				env: {
					DATABASE_URL,
					SECRETS_KEY,
					INSTANCE_ADMIN_SERVICE_ACCOUNTS: value,
				},
				randomBytes: countingRandomBytes(),
				readSecretFile: noSecretFiles,
			});

			expect(config.instanceAdmins).toEqual([]);
		},
	);

	test("reads INSTANCE_ADMIN_SERVICE_ACCOUNTS as service accounts that are instance admins", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				INSTANCE_ADMIN_SERVICE_ACCOUNTS:
					"7d4b8c1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e, 51c2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b",
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.instanceAdmins).toEqual([
			{
				kind: "service_account",
				id: actorId("7d4b8c1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e"),
			},
			{
				kind: "service_account",
				id: actorId("51c2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b"),
			},
		]);
	});

	test.each([
		["a name instead of an ID", "admin"],
		["an empty entry", "7d4b8c1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e,,"],
	])("rejects INSTANCE_ADMIN_SERVICE_ACCOUNTS with %s", (_case, value) => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			INSTANCE_ADMIN_SERVICE_ACCOUNTS: value,
		});

		expect(error.issues).toEqual([
			{
				variable: "INSTANCE_ADMIN_SERVICE_ACCOUNTS",
				problem:
					"must be a comma-separated list of service account IDs (UUIDs)",
			},
		]);
	});

	test("reads INSTANCE_ADMIN_USERS as users that are instance admins, next to the service accounts", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				INSTANCE_ADMIN_SERVICE_ACCOUNTS: "7d4b8c1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e",
				INSTANCE_ADMIN_USERS: "51c2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b",
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.instanceAdmins).toEqual([
			{
				kind: "service_account",
				id: actorId("7d4b8c1e-2f3a-4b5c-8d6e-9f0a1b2c3d4e"),
			},
			{ kind: "user", id: actorId("51c2a3b4-c5d6-4e7f-8a9b-0c1d2e3f4a5b") },
		]);
	});

	test("rejects INSTANCE_ADMIN_USERS with a name instead of an ID", () => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			INSTANCE_ADMIN_USERS: "admin",
		});

		expect(error.issues).toEqual([
			{
				variable: "INSTANCE_ADMIN_USERS",
				problem: "must be a comma-separated list of user IDs (UUIDs)",
			},
		]);
	});
});

describe("loadConfig with Worker-Prozesse", () => {
	test("runs every job in the main process unless told otherwise", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			readSecretFile: noSecretFiles,
			randomBytes: countingRandomBytes(),
		});

		expect(config.jobShare).toEqual({
			role: "main",
			workerJobs: { jobClasses: [], plugins: [] },
		});
	});

	test("reads the role of the process and the jobs of the Worker-Prozesse", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				PROCESS_ROLE: "worker",
				WORKER_JOB_CLASSES: "heavy, media",
				WORKER_PLUGINS: "acme/gallery",
			},
			readSecretFile: noSecretFiles,
			randomBytes: countingRandomBytes(),
		});

		expect(config.jobShare).toEqual({
			role: "worker",
			workerJobs: { jobClasses: ["heavy", "media"], plugins: ["acme/gallery"] },
		});
	});

	test("refuses to start a Worker-Prozess that was given no jobs", () => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			PROCESS_ROLE: "worker",
		});

		expect(error.issues).toEqual([
			{
				variable: "WORKER_JOB_CLASSES",
				problem: "or WORKER_PLUGINS is required when PROCESS_ROLE is worker",
			},
		]);
	});

	test("accepts a Job-Klasse of the maximum length", () => {
		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				WORKER_JOB_CLASSES: LONGEST_JOB_CLASS,
			},
			readSecretFile: noSecretFiles,
			randomBytes: countingRandomBytes(),
		});

		expect(config.jobShare.workerJobs.jobClasses).toEqual([LONGEST_JOB_CLASS]);
	});

	test.each([
		["PROCESS_ROLE", "helper", ROLE_PROBLEM],
		["WORKER_JOB_CLASSES", "Heavy", JOB_CLASSES_PROBLEM],
		["WORKER_JOB_CLASSES", `${LONGEST_JOB_CLASS}a`, JOB_CLASSES_PROBLEM],
		["WORKER_JOB_CLASSES", "heavy,", JOB_CLASSES_PROBLEM],
		["WORKER_JOB_CLASSES", "heavy, ,media", JOB_CLASSES_PROBLEM],
		["WORKER_PLUGINS", "gallery", PLUGINS_PROBLEM],
		["WORKER_PLUGINS", "acme/heavy,,", PLUGINS_PROBLEM],
	])("rejects %s=%s", (variable, value, problem) => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			[variable]: value,
		});

		expect(error.issues).toEqual([{ variable, problem }]);
	});
});

describe("loadConfig with the secrets key", () => {
	test("refuses to start without SECRETS_KEY", () => {
		const error = captureInvalidConfig({ DATABASE_URL });

		expect(error.issues).toEqual([
			{ variable: "SECRETS_KEY", problem: "is required" },
		]);
	});

	test.each([
		["a key of 16 bytes", "c2VjcmV0cy1rZXktb2YtMTY="],
		["a key of 33 bytes", "c2VjcmV0cy1rZXktb2YtdGhpcy10ZXN0LTMzLWJ5dGVz"],
		["text that is not base64", "secrets-key-of-this-test-32-byte"],
	])(
		"refuses to start with %s and names SECRETS_KEY without echoing it",
		(_case, value) => {
			const error = captureInvalidConfig({ DATABASE_URL, SECRETS_KEY: value });

			expect(error.issues).toEqual([
				{
					variable: "SECRETS_KEY",
					problem:
						"must be 32 random bytes in base64, such as the output of openssl rand -base64 32",
				},
			]);
			expect(JSON.stringify(error.issues)).not.toContain(value);
		},
	);

	test("reads the key from the file named by SECRETS_KEY_FILE", () => {
		const fromVariable = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});
		const fromFile = validConfig({
			env: { DATABASE_URL, SECRETS_KEY_FILE: "/run/secrets/secrets_key" },
			randomBytes: countingRandomBytes(),
			readSecretFile: secretFilesOf({
				"/run/secrets/secrets_key": `${SECRETS_KEY}\n`,
			}),
		});
		const sealed = fromVariable.secretsKey.seal("ghp_forge-token", "binding");

		expect(fromFile.secretsKey.open(sealed, "binding")).toBe("ghp_forge-token");
	});

	test("refuses to start with an empty SECRETS_KEY_FILE", () => {
		const error = captureInvalidConfig(
			{ DATABASE_URL, SECRETS_KEY_FILE: "/run/secrets/secrets_key" },
			() => "\n",
		);

		expect(error.issues).toEqual([
			{ variable: "SECRETS_KEY_FILE", problem: "names an empty file" },
		]);
	});

	test.each([
		["JSON", (key: unknown) => JSON.stringify(key), '"[redacted]"'],
		["a string", (key: unknown) => String(key), "[redacted]"],
	])("renders the key as redacted in %s", (_case, render, expected) => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		const rendered = render(config.secretsKey);

		expect(rendered).toBe(expected);
	});

	test.each(INSPECTION_LEAKS)(
		"never shows the key as %s when inspecting the %s",
		(_form, _subject, inspect, leak) => {
			const config = validConfig({
				env: { DATABASE_URL, SECRETS_KEY },
				randomBytes: countingRandomBytes(),
				readSecretFile: noSecretFiles,
			});

			const rendered = inspect(config);

			expect(rendered).not.toContain(leak);
		},
	);
});

const OIDC = {
	OIDC_ISSUER: "https://idp.example/realms/workbench",
	OIDC_CLIENT_ID: "workbench",
	OIDC_CLIENT_SECRET: "s3cr3t-client",
	OIDC_REDIRECT_URL: "https://workbench.example/api/session/oidc/callback",
} as const;

describe("loadConfig with OIDC", () => {
	test("leaves only the local login when no OIDC variable is set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.oidc).toBeNull();
	});

	test("reads the provider, client and redirect URL when every OIDC variable is set", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, ...OIDC },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.oidc?.issuer).toBe("https://idp.example/realms/workbench");
		expect(config.oidc?.clientId).toBe("workbench");
		expect(config.oidc?.clientSecret.reveal()).toBe("s3cr3t-client");
		expect(config.oidc?.redirectUrl.href).toBe(
			"https://workbench.example/api/session/oidc/callback",
		);
	});

	test("reads the client secret from the file named by OIDC_CLIENT_SECRET_FILE", () => {
		const { OIDC_CLIENT_SECRET: _, ...withoutSecret } = OIDC;

		const config = validConfig({
			env: {
				DATABASE_URL,
				SECRETS_KEY,
				...withoutSecret,
				OIDC_CLIENT_SECRET_FILE: "/run/secrets/oidc_client_secret",
			},
			randomBytes: countingRandomBytes(),
			readSecretFile: secretFilesOf({
				"/run/secrets/oidc_client_secret": "s3cr3t-from-file\n",
			}),
		});

		expect(config.oidc?.clientSecret.reveal()).toBe("s3cr3t-from-file");
	});

	test.each([
		{
			missing: ["OIDC_CLIENT_SECRET"],
			given: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_REDIRECT_URL"],
		},
		{
			missing: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_REDIRECT_URL"],
			given: ["OIDC_CLIENT_SECRET"],
		},
		{
			missing: ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_REDIRECT_URL"],
			given: ["OIDC_ISSUER"],
		},
	] as const)(
		"refuses to start with only $given of the OIDC variables and names $missing",
		({ missing, given }) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				...Object.fromEntries(
					given.map((variable) => [variable, OIDC[variable]]),
				),
			});

			expect(error.issues).toEqual(
				missing.map((variable) => ({
					variable,
					problem: "is required when another OIDC variable is set",
				})),
			);
		},
	);

	test.each([
		{ variable: "OIDC_ISSUER", value: "http://idp.example/realms/workbench" },
		{ variable: "OIDC_ISSUER", value: "https://idp.example/realms?x=1" },
		{
			variable: "OIDC_REDIRECT_URL",
			value: "http://workbench.example/api/session/oidc/callback",
		},
		{
			variable: "OIDC_REDIRECT_URL",
			value: "https://workbench.example/callback",
		},
	] as const)(
		"rejects $variable $value and names the variable, not the value",
		({ variable, value }) => {
			const error = captureInvalidConfig({
				DATABASE_URL,
				SECRETS_KEY,
				...OIDC,
				[variable]: value,
			});

			expect(error.issues.map((issue) => issue.variable)).toEqual([variable]);
			expect(JSON.stringify(error.issues)).not.toContain(value);
		},
	);

	test("rejects an issuer longer than 2048 characters", () => {
		const error = captureInvalidConfig({
			DATABASE_URL,
			SECRETS_KEY,
			...OIDC,
			OIDC_ISSUER: `https://idp.example/${"a".repeat(2029)}`,
		});

		expect(error.issues).toEqual([
			{
				variable: "OIDC_ISSUER",
				problem:
					"must be an https:// URL with a host and without query or fragment, with at most 2048 characters",
			},
		]);
	});

	test("accepts an issuer of 2048 characters", () => {
		const issuer = `https://idp.example/${"a".repeat(2028)}`;

		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, ...OIDC, OIDC_ISSUER: issuer },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(config.oidc?.issuer).toBe(issuer);
	});

	test("never exposes the client secret through the config", () => {
		const config = validConfig({
			env: { DATABASE_URL, SECRETS_KEY, ...OIDC },
			randomBytes: countingRandomBytes(),
			readSecretFile: noSecretFiles,
		});

		expect(JSON.stringify(config)).not.toContain(OIDC.OIDC_CLIENT_SECRET);
	});
});

const TOKEN = "wbt_s3cr3t-token";

function filesOf(
	files: Readonly<Record<string, string>>,
): CliConfigSource["readFile"] {
	return (path) => {
		const text = files[path];
		return text === undefined ? { found: "missing" } : { found: "text", text };
	};
}

type InvalidCliConfig = { readonly issues: readonly CliConfigIssue[] };

function captureInvalidCliConfig(source: CliConfigSource): InvalidCliConfig {
	const loaded = loadCliConfig(source);
	if (loaded.valid)
		throw new Error("expected loadCliConfig to reject the configuration");
	return loaded;
}

function validCliConfig(source: CliConfigSource): CliConfig {
	const loaded = loadCliConfig(source);
	if (!loaded.valid)
		throw new Error(
			`expected loadCliConfig to accept the configuration, not to report ${JSON.stringify(loaded.issues)}`,
		);
	return loaded.config;
}

function validClientBuildConfig(
	source: Pick<ConfigSource, "env">,
): ClientBuildConfig {
	const loaded = loadClientBuildConfig(source);
	if (!loaded.valid)
		throw new Error(
			`expected loadClientBuildConfig to accept the environment, not to report ${JSON.stringify(loaded.issues)}`,
		);
	return loaded.config;
}

describe("loadClientBuildConfig", () => {
	test("builds the client into CLIENT_DIRECTORY without needing DATABASE_URL", () => {
		const config = validClientBuildConfig({
			env: { CLIENT_DIRECTORY: "/srv/workbench/client" },
		});

		expect(config.clientDirectory).toBe("/srv/workbench/client");
	});

	test("builds the client into dist/client in the repository when CLIENT_DIRECTORY is not set", () => {
		const config = validClientBuildConfig({ env: {} });

		expect(config.clientDirectory).toBe(
			join(import.meta.dir, "..", "..", "..", "dist", "client"),
		);
	});

	test("builds the built-in source into BUILT_IN_SOURCES_DIRECTORY", () => {
		const config = validClientBuildConfig({
			env: { BUILT_IN_SOURCES_DIRECTORY: "/srv/workbench/sources" },
		});

		expect(config.builtInSourcesDirectory).toBe("/srv/workbench/sources");
	});

	test("builds the built-in source into dist/sources in the repository when BUILT_IN_SOURCES_DIRECTORY is not set", () => {
		const config = validClientBuildConfig({ env: {} });

		expect(config.builtInSourcesDirectory).toBe(
			join(import.meta.dir, "..", "..", "..", "dist", "sources"),
		);
	});

	test("rejects a relative BUILT_IN_SOURCES_DIRECTORY and names it", () => {
		const loaded = loadClientBuildConfig({
			env: { BUILT_IN_SOURCES_DIRECTORY: "dist/sources" },
		});

		expect(loaded).toEqual({
			valid: false,
			issues: [
				{
					variable: "BUILT_IN_SOURCES_DIRECTORY",
					problem: "must be an absolute path",
				},
			],
		});
	});

	test("rejects a relative CLIENT_DIRECTORY and names it", () => {
		const loaded = loadClientBuildConfig({
			env: { CLIENT_DIRECTORY: "dist/client" },
		});

		expect(loaded).toEqual({
			valid: false,
			issues: [
				{ variable: "CLIENT_DIRECTORY", problem: "must be an absolute path" },
			],
		});
	});
});

describe("loadCliConfig", () => {
	test("reads the configuration file under XDG_CONFIG_HOME before the one under HOME", () => {
		const config = validCliConfig({
			env: { XDG_CONFIG_HOME: "/config", HOME: "/home/ada" },
			readFile: filesOf({
				"/config/workbench/cli.json": JSON.stringify({
					url: "https://workbench.example",
					token: TOKEN,
				}),
				"/home/ada/.config/workbench/cli.json": JSON.stringify({
					url: "https://other.example",
					token: "wbt_other",
				}),
			}),
		});

		expect(config.instanceUrl.href).toBe("https://workbench.example/");
		expect(config.token.reveal()).toBe(TOKEN);
	});

	test.each([
		["not JSON", "token = wbt_s3cr3t-token"],
		["an unknown field", JSON.stringify({ token: TOKEN, user: "ada" })],
		["a token that is not a string", JSON.stringify({ token: 42 })],
	])(
		"rejects a configuration file with %s and names the file, not its content",
		(_case, content) => {
			const error = captureInvalidCliConfig({
				env: { HOME: "/home/ada" },
				readFile: filesOf({ "/home/ada/.config/workbench/cli.json": content }),
			});

			expect(error.issues).toEqual([
				{
					subject: "/home/ada/.config/workbench/cli.json",
					problem:
						"must be a JSON object with no other fields than the strings url and token",
				},
			]);
			expect(JSON.stringify(error.issues)).not.toContain(TOKEN);
		},
	);

	test("rejects a URL that is not http or https and names where it came from, not the URL", () => {
		const error = captureInvalidCliConfig({
			env: { HOME: "/home/ada", WORKBENCH_TOKEN: TOKEN },
			readFile: filesOf({
				"/home/ada/.config/workbench/cli.json": JSON.stringify({
					url: "ftp://workbench.example",
				}),
			}),
		});

		expect(error.issues).toEqual([
			{
				subject: "url in /home/ada/.config/workbench/cli.json",
				problem: "must be a http:// or https:// URL with a host",
			},
		]);
	});

	test.each([
		{
			case: "a line break in WORKBENCH_TOKEN",
			env: { WORKBENCH_TOKEN: `${TOKEN}\n` },
			file: {},
			subject: "WORKBENCH_TOKEN",
		},
		{
			case: "a space in WORKBENCH_TOKEN",
			env: { WORKBENCH_TOKEN: `Bearer ${TOKEN}` },
			file: {},
			subject: "WORKBENCH_TOKEN",
		},
		{
			case: "a character beyond ASCII in the token of the file",
			env: {},
			file: { token: `${TOKEN}\u20ac` },
			subject: "token in /home/ada/.config/workbench/cli.json",
		},
	])(
		"rejects a token that cannot be sent as a bearer token in an HTTP header, with $case, and names its source, not the token",
		({ env, file, subject }) => {
			const error = captureInvalidCliConfig({
				env: {
					HOME: "/home/ada",
					WORKBENCH_URL: "http://127.0.0.1:3000",
					...env,
				},
				readFile: filesOf({
					"/home/ada/.config/workbench/cli.json": JSON.stringify(file),
				}),
			});

			expect(error.issues).toEqual([
				{
					subject,
					problem: "must consist of visible ASCII characters only",
				},
			]);
			expect(JSON.stringify(error.issues)).not.toContain(TOKEN);
		},
	);

	test("names only the variables when neither HOME nor XDG_CONFIG_HOME is set", () => {
		const error = captureInvalidCliConfig({ env: {}, readFile: filesOf({}) });

		expect(error.issues).toEqual([
			{ subject: "WORKBENCH_URL", problem: "is required" },
			{ subject: "WORKBENCH_TOKEN", problem: "is required" },
		]);
	});

	test("keeps the token out of its text", () => {
		const config = validCliConfig({
			env: { WORKBENCH_URL: "http://127.0.0.1:3000", WORKBENCH_TOKEN: TOKEN },
			readFile: filesOf({}),
		});

		expect(JSON.stringify(config)).not.toContain(TOKEN);
	});
});

const CONFIG_MODULE = new URL("./config.ts", import.meta.url).pathname;

const LOADING_FROM_THE_ENVIRONMENT = `
import { loadCliConfigFromEnvironment } from ${JSON.stringify(CONFIG_MODULE)};
const loaded = loadCliConfigFromEnvironment();
console.log(
	JSON.stringify(
		loaded.valid
			? { instanceUrl: loaded.config.instanceUrl.href, token: loaded.config.token.reveal() }
			: { issues: loaded.issues },
	),
);
`;

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true, force: true });
});

async function emptyDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-config-"));
	directories.push(directory);
	return directory;
}

async function homeWithConfigFile(content: unknown): Promise<string> {
	const home = await emptyDirectory();
	await mkdir(join(home, ".config", "workbench"), { recursive: true });
	await writeFile(
		join(home, ".config", "workbench", "cli.json"),
		JSON.stringify(content),
	);
	return home;
}

async function loadedFromEnvironment(
	env: Readonly<Record<string, string>>,
): Promise<unknown> {
	const loading = Bun.spawn(
		[process.execPath, "--eval", LOADING_FROM_THE_ENVIRONMENT],
		{ env, stdout: "pipe", stderr: "inherit" },
	);
	const [exitCode, stdout] = await Promise.all([
		loading.exited,
		new Response(loading.stdout).text(),
	]);
	expect(exitCode).toBe(0);
	return JSON.parse(stdout);
}

describe("loadCliConfigFromEnvironment", () => {
	test("reads the configuration file under HOME when XDG_CONFIG_HOME is empty", async () => {
		const home = await homeWithConfigFile({
			url: "https://workbench.example",
			token: TOKEN,
		});

		const loaded = await loadedFromEnvironment({
			XDG_CONFIG_HOME: "",
			HOME: home,
		});

		expect(loaded).toEqual({
			instanceUrl: "https://workbench.example/",
			token: TOKEN,
		});
	});

	test("takes a configuration file missing under XDG_CONFIG_HOME as none, without falling back to HOME", async () => {
		const configHome = await emptyDirectory();
		const home = await homeWithConfigFile({
			url: "https://workbench.example",
			token: TOKEN,
		});
		const path = join(configHome, "workbench", "cli.json");

		const loaded = await loadedFromEnvironment({
			XDG_CONFIG_HOME: configHome,
			HOME: home,
		});

		expect(loaded).toEqual({
			issues: [
				{ subject: `WORKBENCH_URL, or url in ${path}`, problem: "is required" },
				{
					subject: `WORKBENCH_TOKEN, or token in ${path}`,
					problem: "is required",
				},
			],
		});
	});

	test("rejects a WORKBENCH_CONFIG that names a path where no file exists", async () => {
		const directory = await emptyDirectory();

		const loaded = await loadedFromEnvironment({
			WORKBENCH_CONFIG: join(directory, "cli.json"),
			WORKBENCH_TOKEN: TOKEN,
		});

		expect(loaded).toEqual({
			issues: [
				{
					subject: "WORKBENCH_CONFIG",
					problem: "names a file that does not exist",
				},
			],
		});
	});

	test("rejects a WORKBENCH_CONFIG that names a directory as a file that cannot be read", async () => {
		const directory = await emptyDirectory();

		const loaded = await loadedFromEnvironment({
			WORKBENCH_CONFIG: directory,
			WORKBENCH_TOKEN: TOKEN,
		});

		expect(loaded).toEqual({
			issues: [{ subject: directory, problem: "cannot be read" }],
		});
	});
});
