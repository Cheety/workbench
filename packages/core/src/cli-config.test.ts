import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CliConfig,
	type CliConfigIssue,
	type CliConfigSource,
	loadCliConfig,
} from "./cli-config.ts";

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
