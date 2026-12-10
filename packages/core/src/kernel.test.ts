import { afterEach, describe, expect, test } from "bun:test";
import {
	contribute,
	DATABASE_CAPABILITY,
	defineCronJob,
	defineEvent,
	defineEventSubscription,
	defineExtensionPoint,
	defineJob,
	defineOperation,
	definePlugin,
	defineServiceContract,
	eventSubscriptionCapability,
	execCapability,
	implementService,
	type PluginContext,
	type PluginDefinition,
	type RightDefinition,
	SECRETS_CAPABILITY,
	UndeclaredCapabilityError,
} from "@workbench/sdk";
import { z } from "zod";
import { Secret } from "./config.ts";
import {
	type CapabilityProviders,
	type HookTimeout,
	type LoadFailure,
	type MigrateSchemas,
	type PluginPackage,
	startPlugins,
	type UnreadablePackage,
} from "./kernel.ts";
import type { Migration } from "./migration-files.ts";
import { type MigrationRunner, migrateSchemas } from "./schema-migrations.ts";
import { schemaName } from "./schema-name.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
} from "./testing/postgres.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

function packageOf(
	definition: PluginDefinition,
	version = "1.0.0",
): PluginPackage {
	return {
		packageName: `@workbench/plugin-${definition.manifest.name.split("/").at(-1)}`,
		pluginId: definition.manifest.name,
		version,
		loadDefinition: async () => definition,
	};
}

const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) await database.drop();
});

function migratingInto(
	postgres: { readonly url: string },
	stopSignal: AbortSignal = new AbortController().signal,
): MigrateSchemas {
	const runner: MigrationRunner = {
		databaseUrl: new Secret(postgres.url),
		connectionTimeoutMs: 2_000,
		statementTimeoutMs: 5_000,
		logger: recordingLogger().logger,
	};
	return (schemas) => migrateSchemas(runner, schemas, stopSignal);
}

async function pluginSchemasIn(database: FreshDatabase): Promise<string[]> {
	const rows = await database.sql<{ schema_name: string }[]>`
		SELECT schema_name FROM information_schema.schemata
		WHERE starts_with(schema_name, 'plugin_') ORDER BY schema_name`;
	return rows.map((row) => row.schema_name);
}

type AppliedMigration = { readonly schema: string; readonly migration: string };

async function appliedMigrationsIn(
	database: FreshDatabase,
): Promise<AppliedMigration[]> {
	const rows = await database.sql<AppliedMigration[]>`
		SELECT schema_name AS schema, migration FROM core.migrations
		ORDER BY schema_name, migration`;
	return [...rows];
}

async function freshDatabase(): Promise<FreshDatabase> {
	const database = await createFreshDatabase();
	databases.push(database);
	return database;
}

function migratingIntoFreshDatabase(): MigrateSchemas {
	return async (schemas) => migratingInto(await freshDatabase())(schemas);
}

function withMigrations(
	pluginPackage: PluginPackage,
	migrations: readonly Migration[],
): PluginPackage {
	return { ...pluginPackage, loadMigrations: async () => migrations };
}

const CREATE_NOTES: Migration = {
	name: "0001_create_notes.sql",
	sql: "CREATE TABLE notes (id bigint PRIMARY KEY);",
};

const BROKEN_CREATE_NOTES: Migration = {
	name: "0001_create_notes.sql",
	sql: "CREATE TABLE notes (id bigint PRIMARY KEY",
};

type Scenario = {
	readonly packages: readonly PluginPackage[];
	readonly unreadable?: readonly UnreadablePackage[];
	readonly rejected?: readonly LoadFailure[];
	readonly enabledPlugins: readonly string[];
	readonly capabilityProviders?: CapabilityProviders;
	readonly migrateSchemas?: MigrateSchemas;
	readonly hookTimeout?: HookTimeout;
	readonly stopSignal?: AbortSignal;
	readonly workbenchVersion?: string;
};

const NEVER_EXPIRING: HookTimeout = { ms: 10_000, setTimer: () => () => {} };

function hanging(): Promise<void> {
	return new Promise(() => {});
}

function settled(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function byPlugin(failures: readonly LoadFailure[]): LoadFailure[] {
	return [...failures].sort((a, b) => a.plugin.localeCompare(b.plugin));
}

async function start(scenario: Scenario) {
	const { logger, entries } = recordingLogger();
	const plugins = await startPlugins({
		discover: async () => ({
			packages: scenario.packages,
			unreadable: scenario.unreadable ?? [],
			rejected: scenario.rejected ?? [],
		}),
		enabledPlugins: scenario.enabledPlugins,
		capabilityProviders: scenario.capabilityProviders ?? {},
		migrateSchemas: scenario.migrateSchemas ?? migratingIntoFreshDatabase(),
		hookTimeout: scenario.hookTimeout ?? NEVER_EXPIRING,
		sources: OFFLINE_SOURCES,
		secretsKey: testSecretsKey(),
		workbenchVersion: scenario.workbenchVersion ?? WORKBENCH_VERSION,
		...(scenario.stopSignal === undefined
			? {}
			: { stopSignal: scenario.stopSignal }),
		logger,
	});
	return { plugins, entries };
}

function recordingPlugin(
	journal: string[],
	manifest: PluginDefinition["manifest"],
): PluginDefinition {
	return definePlugin({
		manifest,
		activate: () => {
			journal.push(`activate ${manifest.name}`);
		},
		deactivate: () => {
			journal.push(`deactivate ${manifest.name}`);
		},
	});
}

function naming(...facts: readonly string[]) {
	return expect.stringMatching(
		new RegExp(
			facts.map((fact) => `(?=[\\s\\S]*${RegExp.escape(fact)})`).join(""),
		),
	);
}

describe("plugin kernel", () => {
	test("activates a plugin marked active and no other", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(recordingPlugin(journal, { name: "acme/notes" })),
				packageOf(recordingPlugin(journal, { name: "acme/board" })),
			],
			enabledPlugins: ["acme/notes"],
		});

		expect(plugins.active).toEqual(["acme/notes"]);
		expect(plugins.failures).toEqual([]);
		expect(journal).toEqual(["activate acme/notes"]);
	});

	test("activates required plugins first and deactivates in reverse order, only on shutdown", async () => {
		const journal: string[] = [];
		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/notes" }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});
		const journalAtStart = [...journal];

		const outcome = await plugins.deactivate();

		expect(journalAtStart).toEqual([
			"activate acme/notes",
			"activate acme/board",
		]);
		expect(journal).toEqual([
			"activate acme/notes",
			"activate acme/board",
			"deactivate acme/board",
			"deactivate acme/notes",
		]);
		expect(outcome).toBe("clean");
	});

	test("does not load a plugin with an invalid manifest and says what is wrong with it", async () => {
		const { plugins, entries } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: {
							name: "acme/board",
							requires: { "acme/notes": "not a range" },
						},
						activate: "soon",
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		const failure: LoadFailure = {
			plugin: "acme/board",
			reason: "invalid_manifest",
			detail: naming(
				'"@workbench/plugin-board"',
				"manifest.requires.acme/notes",
				"SemVer range",
				"activate",
				"function",
			),
		};
		expect(plugins.active).toEqual([]);
		expect(plugins.failures).toEqual([failure]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				...failure,
			}),
		);
		expect(entries).toContainEqual(
			expect.objectContaining({
				message: "plugins started",
				active: [],
				notLoaded: ["acme/board"],
			}),
		);
	});

	test.each([
		["without a publisher", "board", "a publisher and a name"],
		["core, the name of the core", "core", "a publisher and a name"],
		["with an uppercase letter", "acme/Board", "lowercase letters"],
		["with an underscore", "acme/sticky_board", "lowercase letters"],
		["with a hyphen at its end", "acme/board-", "single hyphens"],
		["by no name at all", undefined, "a publisher and a name"],
		[
			"with a schema name over 63 bytes",
			`acme/board-${"x".repeat(45)}`,
			"63 bytes",
		],
	])(
		"does not load a plugin whose manifest names it %s",
		async (_case, name, fact) => {
			const { plugins } = await start({
				packages: [
					{
						packageName: "@workbench/plugin-board",
						pluginId: "acme/board",
						version: "1.0.0",
						loadDefinition: async () => ({ manifest: { name } }),
					},
				],
				enabledPlugins: ["acme/board"],
			});

			expect(plugins.active).toEqual([]);
			expect(plugins.failures).toEqual([
				{
					plugin: "acme/board",
					reason: "invalid_plugin_id",
					detail: naming('"@workbench/plugin-board"', "manifest.name", fact),
				},
			]);
		},
	);

	test.each([
		[
			"no manifest",
			{ activate: () => {} },
			"1.0.0",
			["manifest must", "object"],
		],
		[
			"no default export",
			undefined,
			"1.0.0",
			["default export", "plugin definition"],
		],
		[
			"a name other than the one package.json declares",
			{ manifest: { name: "acme/notes" } },
			"1.0.0",
			['manifest.name "acme/notes"', '"acme/board"', "package.json"],
		],
		[
			"a required plugin that is not a plugin ID",
			{
				manifest: { name: "acme/board", requires: { "Not A Name": "^1.0.0" } },
			},
			"1.0.0",
			["manifest.requires", '"Not A Name"', "not a plugin ID"],
		],
		[
			"a capability the instance does not offer",
			{ manifest: { name: "acme/board", capabilities: ["teleport"] } },
			"1.0.0",
			["manifest.capabilities", '"teleport"', "does not offer"],
		],
		[
			"an exec capability that names a path instead of a binary",
			{ manifest: { name: "acme/board", capabilities: ["exec:/bin/sh"] } },
			"1.0.0",
			["manifest.capabilities", '"exec:/bin/sh"', "does not offer"],
		],
		[
			"an exec capability that climbs out of the PATH",
			{ manifest: { name: "acme/board", capabilities: ["exec:../git"] } },
			"1.0.0",
			["manifest.capabilities", '"exec:../git"', "does not offer"],
		],
		[
			"an exec capability that names no binary",
			{ manifest: { name: "acme/board", capabilities: ["exec:"] } },
			"1.0.0",
			["manifest.capabilities", '"exec:"', "does not offer"],
		],
		[
			"an exec capability whose binary reads as an option",
			{ manifest: { name: "acme/board", capabilities: ["exec:-rf"] } },
			"1.0.0",
			["manifest.capabilities", '"exec:-rf"', "does not offer"],
		],
		[
			"a workbench range that is not SemVer",
			{ manifest: { name: "acme/board", workbench: "soon" } },
			"1.0.0",
			["manifest.workbench", "SemVer range"],
		],
		[
			"a Job-Klasse that is not a lowercase name",
			{ manifest: { name: "acme/board", jobClass: "Heavy Work" } },
			"1.0.0",
			["manifest.jobClass", "lowercase letters and digits"],
		],
		[
			"an optional dependency that is not a plugin ID",
			{
				manifest: { name: "acme/board", optional: { "Not A Name": "^1.0.0" } },
			},
			"1.0.0",
			["manifest.optional", '"Not A Name"', "not a plugin ID"],
		],
		[
			"an optional dependency whose range is not SemVer",
			{
				manifest: { name: "acme/board", optional: { "acme/notes": "latest" } },
			},
			"1.0.0",
			["manifest.optional.acme/notes", "SemVer range"],
		],
		[
			"a plugin both required and optional",
			{
				manifest: {
					name: "acme/board",
					requires: { "acme/notes": "^1.0.0" },
					optional: { "acme/notes": "^1.0.0" },
				},
			},
			"1.0.0",
			["manifest.optional", '"acme/notes"', "manifest.requires"],
		],
		[
			"an essential mark that is not true or false",
			{ manifest: { name: "acme/board", essential: "yes" } },
			"1.0.0",
			["manifest.essential", "true or false"],
		],
		[
			"a package version that is not SemVer",
			{ manifest: { name: "acme/board" } },
			"one",
			["package.json version", "SemVer version"],
		],
		[
			"no package version",
			{ manifest: { name: "acme/board" } },
			undefined,
			["package.json version", "SemVer version"],
		],
	])(
		"rejects a manifest with %s",
		async (_case, definition, version, facts) => {
			const { plugins } = await start({
				packages: [
					{
						packageName: "@workbench/plugin-board",
						pluginId: "acme/board",
						version,
						loadDefinition: async () => definition,
					},
				],
				enabledPlugins: ["acme/board"],
			});

			expect(plugins.failures).toEqual([
				expect.objectContaining({
					plugin: "acme/board",
					reason: "invalid_manifest",
					detail: naming('"@workbench/plugin-board"', ...facts),
				}),
			]);
		},
	);

	test("does not load the entry of a plugin not marked active", async () => {
		const loaded: string[] = [];
		const tracked = (name: string): PluginPackage => ({
			...packageOf(definePlugin({ manifest: { name } })),
			loadDefinition: async () => {
				loaded.push(name);
				return definePlugin({ manifest: { name } });
			},
		});

		const { plugins } = await start({
			packages: [tracked("acme/board"), tracked("acme/notes")],
			enabledPlugins: ["acme/notes"],
		});

		expect(loaded).toEqual(["acme/notes"]);
		expect(plugins.active).toEqual(["acme/notes"]);
	});

	test("reports no load failure for a broken plugin not marked active", async () => {
		const { plugins, entries } = await start({
			packages: [
				packageOf(definePlugin({ manifest: { name: "acme/board" } }), "one"),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
			],
			enabledPlugins: ["acme/notes"],
		});

		expect(plugins.failures).toEqual([]);
		expect(entries.map((entry) => entry.message)).not.toContain(
			"plugin not loaded",
		);
	});

	test("keeps a plugin apart from a plugin package of the same name", async () => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "acme/notes",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({ manifest: { name: 7 } }),
				},
				packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.failures.map((failure) => failure.plugin)).toEqual([
			"acme/board",
		]);
		expect(plugins.active).toEqual(["acme/notes"]);
	});

	test("tells the operator what a plugin entry threw when it could not be loaded", async () => {
		const { plugins, entries } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: () =>
						Promise.reject(new SyntaxError("Unexpected token '}'")),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming(
					'"@workbench/plugin-board"',
					"plugin entry",
					"SyntaxError",
					"Unexpected token '}'",
				),
				error: {
					name: "SyntaxError",
					message: "Unexpected token '}'",
					stack: expect.stringContaining("kernel.test.ts"),
				},
			},
		]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: "acme/board",
				error: expect.objectContaining({
					name: "SyntaxError",
					message: "Unexpected token '}'",
					stack: expect.stringContaining("kernel.test.ts"),
				}),
			}),
		);
	});

	test.each(["^1.2.0", "~1.4", ">=1.0.0 <2.0.0", "1.x || 2.x", "*", "1.4.0"])(
		"accepts the SemVer range %s in requires",
		async (range) => {
			const { plugins } = await start({
				packages: [
					packageOf(
						definePlugin({
							manifest: {
								name: "acme/board",
								requires: { "acme/notes": range },
							},
						}),
					),
					packageOf(
						definePlugin({ manifest: { name: "acme/notes" } }),
						"1.4.0",
					),
				],
				enabledPlugins: ["acme/board", "acme/notes"],
			});

			expect(plugins.active).toEqual(["acme/notes", "acme/board"]);
		},
	);

	test.each([
		">= 1.0.0",
		"  ^1.2.0  ",
		"1.x||2.x",
		">=1.0.0   <2.0.0",
		"~ 1.4 || >2",
		"<= 1.4.0",
		"1 || 2 || X",
	])("accepts the SemVer range %p with optional whitespace", async (range) => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board", requires: { "acme/notes": range } },
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.failures).toEqual([]);
	});

	test.each([
		["longer than 256 characters", `1${" 1".repeat(128)}`],
		[
			"crafted to make a backtracking matcher run forever",
			`1${"  1".repeat(40)}!`,
		],
	])("rejects a requires range %s", async (_case, range) => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board", requires: { "acme/notes": range } },
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.failures).toEqual([
			expect.objectContaining({
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming(
					'"@workbench/plugin-board"',
					"manifest.requires.acme/notes",
					"SemVer range",
				),
			}),
		]);
	});

	test("does not load a plugin that requires a plugin no plugin package provides", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "missing_dependency",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"^1.0.0",
					"no plugin package",
				),
			},
		]);
		expect(plugins.active).toEqual([]);
		expect(journal).toEqual([]);
	});

	test("does not activate a required plugin not marked active", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/notes" })),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "missing_dependency",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"^1.0.0",
					"not marked active",
				),
			},
		]);
		expect(journal).toEqual([]);
	});

	test("does not load a plugin whose required plugin has an unsuitable version", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/notes": "^2.0.0" },
						},
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "version_mismatch",
				detail: naming('"acme/board"', '"acme/notes"', "^2.0.0", "1.4.0"),
			},
		]);
		expect(plugins.active).toEqual(["acme/notes"]);
	});

	test("does not load plugins that depend on a plugin that was not loaded and names the cause", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/cards",
						requires: { "acme/board": "^1.0.0" },
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^2.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/notes" }), "1.4.0"),
			],
			enabledPlugins: ["acme/cards", "acme/board", "acme/notes"],
		});

		expect(plugins.failures).toContainEqual({
			plugin: "acme/cards",
			reason: "dependency_not_loaded",
			detail: naming(
				'"acme/cards"',
				'"acme/board"',
				"not loaded",
				'"acme/notes"',
				"^2.0.0",
				"1.4.0",
			),
		});
		expect(plugins.failures.map((failure) => failure.plugin)).toEqual([
			"acme/board",
			"acme/cards",
		]);
		expect(journal).toEqual(["activate acme/notes"]);
	});

	test("does not load a plugin that requires a plugin with an invalid manifest", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/notes": "^1.0.0" },
						},
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "one"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.failures).toContainEqual({
			plugin: "acme/board",
			reason: "dependency_not_loaded",
			detail: naming(
				'"acme/board"',
				'"acme/notes"',
				"not loaded",
				'"@workbench/plugin-notes"',
				"package.json version",
			),
		});
		expect(plugins.active).toEqual([]);
	});

	test("reports a plugin marked active that no plugin package provides", async () => {
		const { plugins } = await start({
			packages: [packageOf(definePlugin({ manifest: { name: "acme/notes" } }))],
			enabledPlugins: ["acme/ghost", "acme/notes"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/ghost",
				reason: "unknown_plugin",
				detail: naming('"acme/ghost"', "marked active", "no plugin package"),
			},
		]);
		expect(plugins.active).toEqual(["acme/notes"]);
	});

	test("reports a plugin marked active whose artifact was rejected with the reason of the rejection", async () => {
		const rejection: LoadFailure = {
			plugin: "acme/notes",
			reason: "unsafe_artifact",
			detail:
				'the artifact "acme-notes-1.0.0.tar.gz" of the plugin "acme/notes" is unsafe: the entry "server/plugin.js" is a symlink',
		};

		const { plugins, entries } = await start({
			packages: [packageOf(definePlugin({ manifest: { name: "acme/board" } }))],
			rejected: [rejection],
			enabledPlugins: ["acme/notes", "acme/board"],
		});

		expect(plugins.failures).toEqual([rejection]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				...rejection,
			}),
		);
		expect(plugins.active).toEqual(["acme/board"]);
	});

	test("ignores a rejected artifact of a plugin not marked active", async () => {
		const { plugins } = await start({
			packages: [],
			rejected: [
				{ plugin: "acme/notes", reason: "invalid_artifact", detail: "broken" },
			],
			enabledPlugins: [],
		});

		expect(plugins.failures).toEqual([]);
	});

	test.each([
		["without a publisher", "notes", "a publisher and a name"],
		["with an uppercase letter", "acme/Notes", "lowercase letters"],
		["that is a package name", "@acme/plugin-notes", "a publisher and a name"],
	])(
		"reports a plugin marked active %s as an invalid plugin ID and loads the others",
		async (_case, enabled, fact) => {
			const { plugins } = await start({
				packages: [
					packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
				],
				enabledPlugins: [enabled, "acme/notes"],
			});

			expect(plugins.failures).toEqual([
				{
					plugin: enabled,
					reason: "invalid_plugin_id",
					detail: naming(JSON.stringify(enabled), "marked active", fact),
				},
			]);
			expect(plugins.active).toEqual(["acme/notes"]);
		},
	);

	test("does not load plugins that require each other", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/notes",
						requires: { "acme/board": "^1.0.0" },
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(byPlugin(plugins.failures)).toEqual([
			{
				plugin: "acme/board",
				reason: "dependency_cycle",
				detail: naming(
					'"acme/board"',
					"acme/board -> acme/notes -> acme/board",
				),
			},
			{
				plugin: "acme/notes",
				reason: "dependency_cycle",
				detail: naming(
					'"acme/notes"',
					"acme/board -> acme/notes -> acme/board",
				),
			},
		]);
		expect(journal).toEqual([]);
	});

	test("reports the cycle for each of its plugins and the cause for a plugin that requires one of them", async () => {
		const requiring = (name: string, required: string): PluginPackage =>
			packageOf(
				definePlugin({ manifest: { name, requires: { [required]: "*" } } }),
			);

		const { plugins } = await start({
			packages: [
				requiring("acme/cards", "acme/board"),
				requiring("acme/board", "acme/notes"),
				requiring("acme/notes", "acme/tags"),
				requiring("acme/tags", "acme/board"),
			],
			enabledPlugins: ["acme/cards", "acme/board", "acme/notes", "acme/tags"],
		});

		expect(
			byPlugin(plugins.failures).map(({ plugin, reason }) => ({
				plugin,
				reason,
			})),
		).toEqual([
			{ plugin: "acme/board", reason: "dependency_cycle" },
			{ plugin: "acme/cards", reason: "dependency_not_loaded" },
			{ plugin: "acme/notes", reason: "dependency_cycle" },
			{ plugin: "acme/tags", reason: "dependency_cycle" },
		]);
		expect(
			plugins.failures.find(({ plugin }) => plugin === "acme/board")?.detail,
		).toEqual(
			naming(
				'"acme/board"',
				"acme/board -> acme/notes -> acme/tags -> acme/board",
			),
		);
	});

	test.each([
		[
			"was rejected for another cycle first",
			{
				"acme/cards": ["acme/board"],
				"acme/board": ["acme/notes", "acme/cards"],
				"acme/notes": ["acme/board"],
			},
			{
				board:
					/: (acme\/board -> acme\/cards -> acme\/board|acme\/cards -> acme\/board -> acme\/cards|acme\/board -> acme\/notes -> acme\/board|acme\/notes -> acme\/board -> acme\/notes)$/,
				cards:
					/: (acme\/board -> acme\/cards -> acme\/board|acme\/cards -> acme\/board -> acme\/cards)$/,
				notes:
					/: (acme\/board -> acme\/notes -> acme\/board|acme\/notes -> acme\/board -> acme\/notes)$/,
			},
		],
		[
			"was rejected before the plugin was reached",
			{
				"acme/cards": ["acme/board", "acme/notes"],
				"acme/board": ["acme/cards"],
				"acme/notes": ["acme/board"],
			},
			{
				board:
					/: (acme\/board -> acme\/cards -> acme\/board|acme\/cards -> acme\/board -> acme\/cards|acme\/board -> acme\/cards -> acme\/notes -> acme\/board|acme\/cards -> acme\/notes -> acme\/board -> acme\/cards|acme\/notes -> acme\/board -> acme\/cards -> acme\/notes)$/,
				cards:
					/: (acme\/board -> acme\/cards -> acme\/board|acme\/cards -> acme\/board -> acme\/cards|acme\/board -> acme\/cards -> acme\/notes -> acme\/board|acme\/cards -> acme\/notes -> acme\/board -> acme\/cards|acme\/notes -> acme\/board -> acme\/cards -> acme\/notes)$/,
				notes:
					/: (acme\/board -> acme\/cards -> acme\/notes -> acme\/board|acme\/cards -> acme\/notes -> acme\/board -> acme\/cards|acme\/notes -> acme\/board -> acme\/cards -> acme\/notes)$/,
			},
		],
	])(
		"reports a cycle it is part of for a plugin of a cycle whose required plugin %s",
		async (_case, requirements, cycleOf) => {
			const { plugins } = await start({
				packages: Object.entries(requirements).map(([name, required]) =>
					packageOf(
						definePlugin({
							manifest: {
								name,
								requires: Object.fromEntries(
									required.map((requiredName) => [requiredName, "*"]),
								),
							},
						}),
					),
				),
				enabledPlugins: Object.keys(requirements),
			});

			expect(byPlugin(plugins.failures)).toEqual([
				{
					plugin: "acme/board",
					reason: "dependency_cycle",
					detail: expect.stringMatching(cycleOf.board),
				},
				{
					plugin: "acme/cards",
					reason: "dependency_cycle",
					detail: expect.stringMatching(cycleOf.cards),
				},
				{
					plugin: "acme/notes",
					reason: "dependency_cycle",
					detail: expect.stringMatching(cycleOf.notes),
				},
			]);
		},
	);

	test("loads none of several plugin packages that declare the same plugin name", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(recordingPlugin(journal, { name: "acme/notes" })),
				{
					...packageOf(recordingPlugin(journal, { name: "acme/notes" })),
					packageName: "@workbench/plugin-notes-copy",
				},
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
			],
			enabledPlugins: ["acme/notes", "acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "duplicate_plugin",
				detail: naming(
					'"acme/notes"',
					'"@workbench/plugin-notes"',
					'"@workbench/plugin-notes-copy"',
				),
			},
			expect.objectContaining({
				plugin: "acme/board",
				reason: "dependency_not_loaded",
			}),
		]);
		expect(journal).toEqual([]);
	});

	test("ignores plugin packages that declare the same plugin name while it is not marked active", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
				{
					...packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
					packageName: "@workbench/plugin-notes-copy",
				},
				packageOf(definePlugin({ manifest: { name: "acme/board" } })),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.active).toEqual(["acme/board"]);
	});

	test("does not load a plugin whose activation fails, nor the plugins requiring it", async () => {
		const journal: string[] = [];

		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							throw new TypeError("notes table is missing");
						},
						deactivate: () => {
							journal.push("deactivate acme/notes");
						},
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/board", "acme/notes", "acme/cards"],
		});
		await plugins.deactivate();

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "activation_failed",
				detail: naming(
					'"acme/notes"',
					"activate",
					"TypeError",
					"notes table is missing",
				),
				error: {
					name: "TypeError",
					message: "notes table is missing",
					stack: expect.stringContaining("kernel.test.ts"),
				},
			},
			{
				plugin: "acme/board",
				reason: "dependency_not_loaded",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"not loaded",
					"TypeError",
					"notes table is missing",
				),
			},
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards", "deactivate acme/cards"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				message: "plugin not loaded",
				plugin: "acme/notes",
				error: expect.objectContaining({ message: "notes table is missing" }),
			}),
		);
	});

	test("leaves a plugin that failed midway through activation to clean up after itself", async () => {
		const journal: string[] = [];
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							journal.push("notes opened its index");
							throw new Error("notes table is missing");
						},
						deactivate: () => {
							journal.push("deactivate acme/notes");
						},
					}),
				),
			],
			enabledPlugins: ["acme/notes"],
		});

		await plugins.deactivate();

		expect(plugins.active).toEqual([]);
		expect(journal).toEqual(["notes opened its index"]);
	});

	test("reports what a plugin threw even when it is not an Error", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => Promise.reject("notes table is missing"),
					}),
				),
			],
			enabledPlugins: ["acme/notes"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "activation_failed",
				detail: naming(
					'"acme/notes"',
					"activate",
					"unknown",
					"notes table is missing",
				),
				error: { name: "unknown", message: "notes table is missing" },
			},
		]);
	});

	test("gives up on a plugin that does not finish activating and starts the others", async () => {
		const journal: string[] = [];
		const timers = manualTimer();
		const activating = Promise.withResolvers<void>();

		const starting = start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							activating.resolve();
							return hanging();
						},
						deactivate: () => {
							journal.push("deactivate acme/notes");
						},
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/board", "acme/cards"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await activating.promise;
		timers.expire();
		const { plugins } = await starting;
		await plugins.deactivate();

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "activation_timed_out",
				detail: naming('"acme/notes"', "activating", "5000 ms"),
			},
			{
				plugin: "acme/board",
				reason: "dependency_not_loaded",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"not loaded",
					"activating",
					"5000 ms",
				),
			},
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards", "deactivate acme/cards"]);
	});

	test("ignores an activation that fails after it has timed out", async () => {
		const timers = manualTimer();
		const activating = Promise.withResolvers<void>();
		const activation = Promise.withResolvers<void>();

		const starting = start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							activating.resolve();
							return activation.promise;
						},
					}),
				),
			],
			enabledPlugins: ["acme/notes"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await activating.promise;
		timers.expire();
		const { plugins, entries } = await starting;
		activation.reject(new Error("too late"));
		await settled();

		expect(plugins.failures.map((failure) => failure.reason)).toEqual([
			"activation_timed_out",
		]);
		expect(JSON.stringify(entries)).not.toContain("too late");
	});

	test("gives up on a plugin that does not finish deactivating and deactivates the others", async () => {
		const journal: string[] = [];
		const timers = manualTimer();
		const { plugins, entries } = await start({
			packages: [
				packageOf(recordingPlugin(journal, { name: "acme/notes" })),
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						deactivate: hanging,
					}),
				),
			],
			enabledPlugins: ["acme/notes", "acme/board"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		const timerSet = timers.set();

		const deactivating = plugins.deactivate();
		await timerSet;
		timers.expire();
		const outcome = await deactivating;

		expect(outcome).toBe("incomplete");
		expect(journal).toEqual(["activate acme/notes", "deactivate acme/notes"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin deactivation timed out",
				plugin: "acme/board",
				timeoutMs: 5000,
			}),
		);
	});

	test("stops the clock of every load, activation and deactivation that finishes in time", async () => {
		const timers = manualTimer();
		const { plugins } = await start({
			packages: [
				packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
				packageOf(definePlugin({ manifest: { name: "acme/board" } })),
			],
			enabledPlugins: ["acme/notes", "acme/board"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});

		await plugins.deactivate();

		expect(new Set(timers.delaysMs)).toEqual(new Set([5000]));
		expect(timers.pendingCount()).toBe(0);
	});

	test("hands a plugin the capabilities its manifest declares and no others", async () => {
		const clock = { now: () => new Date("2026-11-26T08:00:00.000Z") };
		const provided: string[] = [];
		const contexts = new Map<string, PluginContext>();
		const capturing = (
			manifest: PluginDefinition["manifest"],
		): PluginDefinition =>
			definePlugin({
				manifest,
				activate: (ctx) => {
					contexts.set(manifest.name, ctx);
				},
			});

		await start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/notes", capabilities: ["clock"] },
						activate: (ctx: PluginContext) => {
							contexts.set("acme/notes", ctx);
						},
					}),
				},
				packageOf(capturing({ name: "acme/board" })),
			],
			enabledPlugins: ["acme/notes", "acme/board"],
			capabilityProviders: {
				clock: () => {
					provided.push("clock");
					return clock;
				},
				vault: () => {
					provided.push("vault");
					return {};
				},
			},
		});

		expect(contexts.get("acme/notes")?.capability("clock")).toBe(clock);
		expect(() => contexts.get("acme/notes")?.capability("vault")).toThrow(
			UndeclaredCapabilityError,
		);
		expect(() => contexts.get("acme/notes")?.capability("vault")).toThrow(
			/"acme\/notes".*"vault"/,
		);
		expect(() => contexts.get("acme/board")?.capability("clock")).toThrow(
			UndeclaredCapabilityError,
		);
		expect(() => contexts.get("acme/board")?.capability("clock")).toThrow(
			/"acme\/board".*"clock"/,
		);
		expect(provided).toEqual(["clock"]);
	});

	test("keeps deactivating when one plugin fails to deactivate and reports it", async () => {
		const journal: string[] = [];
		const { plugins, entries } = await start({
			packages: [
				packageOf(recordingPlugin(journal, { name: "acme/notes" })),
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						deactivate: () =>
							Promise.reject(new RangeError("queue not drained")),
					}),
				),
			],
			enabledPlugins: ["acme/notes", "acme/board"],
		});

		const outcome = await plugins.deactivate();

		expect(outcome).toBe("incomplete");
		expect(journal).toEqual(["activate acme/notes", "deactivate acme/notes"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin failed to deactivate",
				plugin: "acme/board",
				error: {
					name: "RangeError",
					message: "queue not drained",
					stack: expect.stringContaining("kernel.test.ts"),
				},
			}),
		);
	});

	test("deactivates each plugin once, however often shutdown asks", async () => {
		const journal: string[] = [];
		const { plugins } = await start({
			packages: [packageOf(recordingPlugin(journal, { name: "acme/notes" }))],
			enabledPlugins: ["acme/notes"],
		});

		const outcomes = await Promise.all([
			plugins.deactivate(),
			plugins.deactivate(),
		]);

		expect(outcomes).toEqual(["clean", "clean"]);
		expect(journal).toEqual(["activate acme/notes", "deactivate acme/notes"]);
	});

	test("tells the operator which plugin package it could not read and loads the others", async () => {
		const { plugins, entries } = await start({
			packages: [packageOf(definePlugin({ manifest: { name: "acme/notes" } }))],
			unreadable: [
				{
					directory: "/app/packages/plugin-board",
					problem: "package.json is not valid JSON",
				},
			],
			enabledPlugins: ["acme/notes"],
		});

		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin package ignored",
				directory: "/app/packages/plugin-board",
				problem: "package.json is not valid JSON",
			}),
		);
		expect(plugins.active).toEqual(["acme/notes"]);
		expect(plugins.failures).toEqual([]);
	});

	test("starts without plugins and reports it when discovery fails", async () => {
		const { logger, entries } = recordingLogger();
		const failure = Object.assign(new Error("s3cr3t-detail"), {
			code: "EACCES",
		});

		const plugins = await startPlugins({
			discover: () => Promise.reject(failure),
			enabledPlugins: ["acme/notes"],
			capabilityProviders: {},
			migrateSchemas: migratingIntoFreshDatabase(),
			hookTimeout: NEVER_EXPIRING,
			sources: OFFLINE_SOURCES,
			secretsKey: testSecretsKey(),
			workbenchVersion: WORKBENCH_VERSION,
			logger,
		});

		expect(plugins.active).toEqual([]);
		expect(plugins.failures.map((failure) => failure.reason)).toEqual([
			"unknown_plugin",
		]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin discovery failed",
				reason: "EACCES",
			}),
		);
		expect(JSON.stringify(entries)).not.toContain("s3cr3t-detail");
	});

	test("logs each lifecycle step from discovery to deactivation", async () => {
		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/notes": "^1.0.0" },
						},
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		await plugins.deactivate();

		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: "info",
					message: "plugins discovered",
					packages: ["@workbench/plugin-board", "@workbench/plugin-notes"],
				}),
				expect.objectContaining({
					level: "info",
					message: "plugins resolved",
					activationOrder: ["acme/notes", "acme/board"],
				}),
				expect.objectContaining({
					level: "info",
					message: "plugin activated",
					plugin: "acme/notes",
					version: "1.4.0",
				}),
				expect.objectContaining({
					level: "info",
					message: "plugin activated",
					plugin: "acme/board",
					version: "1.0.0",
				}),
				expect.objectContaining({
					level: "info",
					message: "plugins started",
					active: ["acme/notes", "acme/board"],
					notLoaded: [],
				}),
			]),
		);
		expect(
			entries
				.filter(({ message }) => message === "plugin deactivated")
				.map(({ level, plugin }) => ({ level, plugin })),
		).toEqual([
			{ level: "info", plugin: "acme/board" },
			{ level: "info", plugin: "acme/notes" },
		]);
	});

	test("gives up on a plugin entry that does not finish loading and starts the others", async () => {
		const journal: string[] = [];
		const timers = manualTimer();
		const timerSet = timers.set();

		const starting = start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: () => new Promise(() => {}),
				},
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/board", "acme/cards"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await timerSet;
		timers.expire();
		const { plugins, entries } = await starting;

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "load_timed_out",
				detail: naming('"@workbench/plugin-notes"', "plugin entry", "5000 ms"),
			},
			{
				plugin: "acme/board",
				reason: "dependency_not_loaded",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"not loaded",
					"plugin entry",
					"5000 ms",
				),
			},
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: "acme/notes",
				reason: "load_timed_out",
			}),
		);
	});

	test("ignores a plugin entry that fails to load after it has timed out", async () => {
		const timers = manualTimer();
		const timerSet = timers.set();
		const loading = Promise.withResolvers<unknown>();

		const starting = start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: () => loading.promise,
				},
			],
			enabledPlugins: ["acme/notes"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await timerSet;
		timers.expire();
		const { plugins, entries } = await starting;
		loading.reject(new Error("too late"));
		await settled();

		expect(plugins.failures.map((failure) => failure.reason)).toEqual([
			"load_timed_out",
		]);
		expect(JSON.stringify(entries)).not.toContain("too late");
	});

	test("activates no further plugin once it is told to stop and deactivates the active ones", async () => {
		const journal: string[] = [];
		const stop = new AbortController();

		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							journal.push("activate acme/notes");
							stop.abort();
						},
						deactivate: () => {
							journal.push("deactivate acme/notes");
						},
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/board" })),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/board", "acme/cards"],
			stopSignal: stop.signal,
		});
		await plugins.deactivate();

		expect(plugins.active).toEqual(["acme/notes"]);
		expect(plugins.failures).toEqual([]);
		expect(journal).toEqual(["activate acme/notes", "deactivate acme/notes"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "plugin start stopped",
				notActivated: ["acme/board", "acme/cards"],
			}),
		);
	});

	test("loads no plugin entry when it is told to stop before the plugins are resolved", async () => {
		const loaded: string[] = [];
		const stop = new AbortController();
		stop.abort();

		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: async () => {
						loaded.push("acme/notes");
						return definePlugin({ manifest: { name: "acme/notes" } });
					},
				},
			],
			enabledPlugins: ["acme/notes"],
			stopSignal: stop.signal,
		});

		expect(loaded).toEqual([]);
		expect(plugins.active).toEqual([]);
		expect(plugins.failures).toEqual([]);
	});

	test("stops the clock of a plugin entry whose loading throws at once", async () => {
		const timers = manualTimer();

		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: () => {
						throw new SyntaxError("Unexpected token '}'");
					},
				},
			],
			enabledPlugins: ["acme/notes"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});

		expect(plugins.failures.map((failure) => failure.reason)).toEqual([
			"invalid_manifest",
		]);
		expect(timers.pendingCount()).toBe(0);
	});

	test("does not blame a plugin for a capability the instance fails to provide", async () => {
		const journal: string[] = [];
		const timers = manualTimer();

		const { plugins, entries } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-notes",
					pluginId: "acme/notes",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/notes", capabilities: ["clock"] },
						activate: () => {
							journal.push("activate acme/notes");
						},
						deactivate: () => {
							journal.push("deactivate acme/notes");
						},
					}),
				},
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/board", "acme/cards"],
			capabilityProviders: {
				clock: () => {
					throw new RangeError("clock offline");
				},
			},
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "capability_unavailable",
				detail: naming(
					'"acme/notes"',
					'capability "clock"',
					"RangeError",
					"clock offline",
				),
				error: {
					name: "RangeError",
					message: "clock offline",
					stack: expect.stringContaining("kernel.test.ts"),
				},
			},
			{
				plugin: "acme/board",
				reason: "dependency_not_loaded",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"not loaded",
					'"clock"',
					"clock offline",
				),
			},
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards"]);
		expect(timers.pendingCount()).toBe(0);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				plugin: "acme/notes",
				reason: "capability_unavailable",
			}),
		);
	});

	test("tells the operator what discovery threw when it fails for no system reason", async () => {
		const { logger, entries } = recordingLogger();

		await startPlugins({
			discover: () => Promise.reject(new TypeError("packages is not iterable")),
			enabledPlugins: [],
			capabilityProviders: {},
			migrateSchemas: migratingIntoFreshDatabase(),
			hookTimeout: NEVER_EXPIRING,
			sources: OFFLINE_SOURCES,
			secretsKey: testSecretsKey(),
			workbenchVersion: WORKBENCH_VERSION,
			logger,
		});

		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin discovery failed",
				reason: "unknown",
				error: {
					name: "TypeError",
					message: "packages is not iterable",
					stack: expect.stringContaining("kernel.test.ts"),
				},
			}),
		);
	});
});

describe("optional dependencies of a plugin", () => {
	test("activates an active optional dependency first and tells the plugin it is active and matching", async () => {
		const journal: string[] = [];
		const contexts = new Map<string, PluginContext>();
		const capturing = (
			manifest: PluginDefinition["manifest"],
		): PluginDefinition =>
			definePlugin({
				manifest,
				activate: (ctx) => {
					journal.push(`activate ${manifest.name}`);
					contexts.set(manifest.name, ctx);
				},
			});

		const { plugins } = await start({
			packages: [
				packageOf(
					capturing({
						name: "acme/board",
						optional: { "acme/notes": "^1.0.0", "acme/tags": "^1.0.0" },
					}),
				),
				packageOf(capturing({ name: "acme/notes" }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(journal).toEqual(["activate acme/notes", "activate acme/board"]);
		expect(plugins.active).toEqual(["acme/notes", "acme/board"]);
		expect([
			...(contexts.get("acme/board")?.activeOptionalDependencies ?? []),
		]).toEqual(["acme/notes"]);
		expect([
			...(contexts.get("acme/notes")?.activeOptionalDependencies ?? []),
		]).toEqual([]);
	});

	test("loads a plugin whose optional dependency has an unsuitable version, warns of it in the log and tells the plugin it is not there", async () => {
		const contexts = new Map<string, PluginContext>();

		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							optional: { "acme/notes": "^2.0.0" },
						},
						activate: (ctx) => {
							contexts.set("acme/board", ctx);
						},
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/notes" } }), "1.4.0"),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.active.toSorted()).toEqual(["acme/board", "acme/notes"]);
		expect(plugins.failures).toEqual([]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "optional dependency ignored",
				plugin: "acme/board",
				reason: "optional_dependency_mismatch",
				detail: naming('"acme/board"', '"acme/notes"', "^2.0.0", "1.4.0"),
			}),
		);
		expect([
			...(contexts.get("acme/board")?.activeOptionalDependencies ?? []),
		]).toEqual([]);
	});

	test("loads a plugin whose optional dependency failed to activate and tells the plugin it is not there", async () => {
		const contexts = new Map<string, PluginContext>();

		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board", optional: { "acme/notes": "*" } },
						activate: (ctx) => {
							contexts.set("acme/board", ctx);
						},
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes" },
						activate: () => {
							throw new Error("notes are broken");
						},
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(plugins.active).toEqual(["acme/board"]);
		expect(
			plugins.failures.map(({ plugin, reason }) => ({ plugin, reason })),
		).toEqual([{ plugin: "acme/notes", reason: "activation_failed" }]);
		expect([
			...(contexts.get("acme/board")?.activeOptionalDependencies ?? []),
		]).toEqual([]);
	});

	test("does not load plugins in a cycle through an optional dependency", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						optional: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/notes",
						requires: { "acme/board": "^1.0.0" },
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/notes"],
		});

		expect(byPlugin(plugins.failures)).toEqual([
			{
				plugin: "acme/board",
				reason: "dependency_cycle",
				detail: naming("acme/board -> acme/notes -> acme/board"),
			},
			{
				plugin: "acme/notes",
				reason: "dependency_cycle",
				detail: naming("acme/board -> acme/notes -> acme/board"),
			},
		]);
		expect(journal).toEqual([]);
	});
});

describe("the workbench range of a plugin", () => {
	test("keeps only a plugin out whose range the version of the instance does not satisfy, and loads the others", async () => {
		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board", workbench: "^1.0.0" },
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/notes", workbench: "^2.0.0" },
					}),
				),
				packageOf(definePlugin({ manifest: { name: "acme/tags" } })),
			],
			enabledPlugins: ["acme/board", "acme/notes", "acme/tags"],
			workbenchVersion: "2.1.0",
		});

		const failure: LoadFailure = {
			plugin: "acme/board",
			reason: "incompatible_workbench",
			detail: naming('"acme/board"', "^1.0.0", "2.1.0"),
		};
		expect(plugins.failures).toEqual([failure]);
		expect(plugins.active).toEqual(["acme/notes", "acme/tags"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				...failure,
			}),
		);
	});
});

describe("plugin schemas", () => {
	function capturingContexts() {
		const contexts = new Map<string, PluginContext>();
		const plugin = (manifest: PluginDefinition["manifest"]): PluginDefinition =>
			definePlugin({
				manifest,
				activate: (ctx) => {
					contexts.set(manifest.name, ctx);
				},
			});
		return { contexts, plugin };
	}

	test("migrates the schema of each plugin with the database capability before activating any plugin", async () => {
		const database = await freshDatabase();
		const seenAtActivation: unknown[] = [];
		const observing = (manifest: PluginDefinition["manifest"]) =>
			definePlugin({
				manifest,
				activate: async () => {
					seenAtActivation.push({
						plugin: manifest.name,
						schemas: await pluginSchemasIn(database),
						applied: await appliedMigrationsIn(database),
					});
				},
			});

		await start({
			packages: [
				withMigrations(
					packageOf(
						observing({
							name: "acme/sticky-notes",
							capabilities: ["database"],
						}),
					),
					[CREATE_NOTES],
				),
				packageOf(
					observing({ name: "acme/board", capabilities: ["database"] }),
				),
				packageOf(observing({ name: "acme/cards" })),
			],
			enabledPlugins: ["acme/cards", "acme/sticky-notes", "acme/board"],
			migrateSchemas: migratingInto(database),
		});

		const migrated = {
			schemas: ["plugin_acme__board", "plugin_acme__sticky_notes"],
			applied: [
				{
					schema: "plugin_acme__sticky_notes",
					migration: "0001_create_notes.sql",
				},
			],
		};
		expect(seenAtActivation).toHaveLength(3);
		expect(seenAtActivation).toEqual(
			expect.arrayContaining([
				{ plugin: "acme/cards", ...migrated },
				{ plugin: "acme/sticky-notes", ...migrated },
				{ plugin: "acme/board", ...migrated },
			]),
		);
	});

	test("tells a plugin with the database capability the name of its schema", async () => {
		const { contexts, plugin } = capturingContexts();

		await start({
			packages: [
				packageOf(
					plugin({ name: "acme/sticky-notes", capabilities: ["database"] }),
				),
				packageOf(plugin({ name: "acme/cards" })),
			],
			enabledPlugins: ["acme/sticky-notes", "acme/cards"],
		});

		expect(contexts.get("acme/sticky-notes")?.capability("database")).toEqual({
			schema: schemaName("plugin_acme__sticky_notes"),
		});
		expect(() => contexts.get("acme/cards")?.capability("database")).toThrow(
			UndeclaredCapabilityError,
		);
		expect(() => contexts.get("acme/cards")?.capability("database")).toThrow(
			'plugin "acme/cards" did not declare the capability "database" in its manifest',
		);
	});

	test("hands a plugin with the secrets capability no value in activate, where it reads no secret", async () => {
		const { contexts, plugin } = capturingContexts();

		await start({
			packages: [
				packageOf(plugin({ name: "acme/forge", capabilities: ["secrets"] })),
			],
			enabledPlugins: ["acme/forge"],
		});

		expect(contexts.get("acme/forge")?.capability("secrets")).toBeUndefined();
	});

	test("hands out each capability of the core as the type the SDK names for it", async () => {
		const read: unknown[] = [];

		await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/forge",
							capabilities: [
								DATABASE_CAPABILITY,
								SECRETS_CAPABILITY,
								execCapability("git"),
								eventSubscriptionCapability(cardCreated),
							],
						},
						subscriptions: [countCard],
						activate: (ctx) => {
							read.push({
								schema: ctx.capability(DATABASE_CAPABILITY).schema,
								secrets: ctx.capability(SECRETS_CAPABILITY),
								binary: ctx.capability(execCapability("git")),
								event: ctx.capability(eventSubscriptionCapability(cardCreated))
									.event,
							});
						},
					}),
				),
			],
			enabledPlugins: ["acme/forge"],
		});

		expect(read).toEqual([
			{
				schema: schemaName("plugin_acme__forge"),
				secrets: undefined,
				binary: undefined,
				event: "acme/board.CardCreated",
			},
		]);
	});

	test("does not load a plugin whose schema migration fails, nor the plugins requiring it", async () => {
		const journal: string[] = [];

		const { plugins, entries } = await start({
			packages: [
				withMigrations(
					packageOf(
						recordingPlugin(journal, {
							name: "acme/notes",
							capabilities: ["database"],
						}),
					),
					[BROKEN_CREATE_NOTES],
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/board",
						requires: { "acme/notes": "^1.0.0" },
					}),
				),
				packageOf(
					recordingPlugin(journal, {
						name: "acme/cards",
						capabilities: ["database"],
					}),
				),
			],
			enabledPlugins: ["acme/notes", "acme/board", "acme/cards"],
		});

		const failure: LoadFailure = {
			plugin: "acme/notes",
			reason: "migration_failed",
			detail: naming(
				'"acme/notes"',
				'"0001_create_notes.sql"',
				'"plugin_acme__notes"',
				"PostgresError",
				"syntax error",
			),
			error: expect.objectContaining({ name: "PostgresError" }),
		};
		expect(plugins.failures).toEqual([
			failure,
			{
				plugin: "acme/board",
				reason: "dependency_not_loaded",
				detail: naming(
					'"acme/board"',
					'"acme/notes"',
					"not loaded",
					'"0001_create_notes.sql"',
					"syntax error",
				),
			},
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin not loaded",
				...failure,
			}),
		);
	});

	test("does not load the plugins with the database capability when the migration cannot run at all", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				packageOf(
					recordingPlugin(journal, {
						name: "acme/notes",
						capabilities: ["database"],
					}),
				),
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/cards"],
			migrateSchemas: migratingInto(PostgresGate.create()),
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "migration_failed",
				detail: naming('"acme/notes"', "schema", "PostgresError"),
				error: expect.objectContaining({
					name: "PostgresError",
					message: expect.any(String),
				}),
			},
		]);
		expect(journal).toEqual(["activate acme/cards"]);
	});

	test("attributes a failed migration to the plugin owning its schema, not to the plugin migrated before it", async () => {
		const journal: string[] = [];

		const { plugins } = await start({
			packages: [
				withMigrations(
					packageOf(
						recordingPlugin(journal, {
							name: "acme/cards",
							capabilities: ["database"],
						}),
					),
					[CREATE_NOTES],
				),
				withMigrations(
					packageOf(
						recordingPlugin(journal, {
							name: "acme/notes",
							capabilities: ["database"],
						}),
					),
					[BROKEN_CREATE_NOTES],
				),
			],
			enabledPlugins: ["acme/cards", "acme/notes"],
		});

		expect(plugins.failures).toEqual([
			expect.objectContaining({
				plugin: "acme/notes",
				reason: "migration_failed",
			}),
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(journal).toEqual(["activate acme/cards"]);
	});

	test("neither activates the plugins nor reports them as not loaded when the migration run is stopped", async () => {
		const database = await freshDatabase();
		const stop = new AbortController();
		const journal: string[] = [];

		const { plugins, entries } = await start({
			packages: [
				{
					...packageOf(
						recordingPlugin(journal, {
							name: "acme/notes",
							capabilities: ["database"],
						}),
					),
					loadMigrations: async () => {
						stop.abort();
						return [CREATE_NOTES];
					},
				},
				packageOf(recordingPlugin(journal, { name: "acme/cards" })),
			],
			enabledPlugins: ["acme/notes", "acme/cards"],
			migrateSchemas: migratingInto(database, stop.signal),
			stopSignal: stop.signal,
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.active).toEqual([]);
		expect(journal).toEqual([]);
		expect(await pluginSchemasIn(database)).toEqual([]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "plugin start stopped",
				notActivated: ["acme/notes", "acme/cards"],
			}),
		);
	});

	test("does not load a plugin whose migrations cannot be read and migrates the others", async () => {
		const database = await freshDatabase();

		const { plugins } = await start({
			packages: [
				{
					...packageOf(
						definePlugin({
							manifest: { name: "acme/notes", capabilities: ["database"] },
						}),
					),
					loadMigrations: () =>
						Promise.reject(
							new Error('"create_notes.sql" does not start with a number'),
						),
				},
				withMigrations(
					packageOf(
						definePlugin({
							manifest: { name: "acme/cards", capabilities: ["database"] },
						}),
					),
					[CREATE_NOTES],
				),
			],
			enabledPlugins: ["acme/notes", "acme/cards"],
			migrateSchemas: migratingInto(database),
		});

		expect(plugins.failures).toEqual([
			expect.objectContaining({
				plugin: "acme/notes",
				reason: "migration_failed",
				detail: naming(
					'"acme/notes"',
					"schema",
					'"create_notes.sql"',
					"does not start with a number",
				),
			}),
		]);
		expect(plugins.active).toEqual(["acme/cards"]);
		expect(await pluginSchemasIn(database)).toEqual(["plugin_acme__cards"]);
		expect(await appliedMigrationsIn(database)).toEqual([
			{ schema: "plugin_acme__cards", migration: "0001_create_notes.sql" },
		]);
	});

	test("migrates no schema once it is told to stop while loading the plugins", async () => {
		const database = await freshDatabase();
		const stop = new AbortController();

		const { plugins } = await start({
			packages: [
				{
					...packageOf(
						definePlugin({
							manifest: { name: "acme/notes", capabilities: ["database"] },
						}),
					),
					loadDefinition: async () => {
						stop.abort();
						return definePlugin({
							manifest: { name: "acme/notes", capabilities: ["database"] },
						});
					},
				},
			],
			enabledPlugins: ["acme/notes"],
			migrateSchemas: migratingInto(database),
			stopSignal: stop.signal,
		});

		expect(plugins.active).toEqual([]);
		expect(await pluginSchemasIn(database)).toEqual([]);
	});

	test("does not load a plugin that ships migrations without declaring the database capability", async () => {
		const { plugins } = await start({
			packages: [
				withMigrations(
					packageOf(definePlugin({ manifest: { name: "acme/notes" } })),
					[CREATE_NOTES],
				),
			],
			enabledPlugins: ["acme/notes"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/notes",
				reason: "invalid_manifest",
				detail: naming(
					'"@workbench/plugin-notes"',
					"migrations",
					"manifest.capabilities",
					'"database"',
				),
			},
		]);
	});

	test("does not load a plugin whose name is too long for the name of its schema, and migrates nothing for it", async () => {
		const database = await freshDatabase();
		const name = `acme/notes-${"a".repeat(45)}`;

		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({ manifest: { name, capabilities: ["database"] } }),
				),
			],
			enabledPlugins: [name],
			migrateSchemas: migratingInto(database),
		});

		expect(plugins.failures).toEqual([
			{
				plugin: name,
				reason: "invalid_plugin_id",
				detail: naming(`"${name}"`, "marked active", "63 bytes"),
			},
		]);
		expect(await pluginSchemasIn(database)).toEqual([]);
	});
});

describe("plugin schemas in Postgres", () => {
	test("creates a schema with its tables only for the plugin with the database capability", async () => {
		const database = await freshDatabase();

		await start({
			packages: [
				withMigrations(
					packageOf(
						definePlugin({
							manifest: {
								name: "acme/sticky-notes",
								capabilities: ["database"],
							},
						}),
					),
					[CREATE_NOTES],
				),
				packageOf(definePlugin({ manifest: { name: "acme/cards" } })),
			],
			enabledPlugins: ["acme/sticky-notes", "acme/cards"],
			migrateSchemas: migratingInto(database),
		});

		const tables = await database.sql<{ table_name: string }[]>`
			SELECT table_name FROM information_schema.tables
			WHERE table_schema = 'plugin_acme__sticky_notes'`;
		expect(await pluginSchemasIn(database)).toEqual([
			"plugin_acme__sticky_notes",
		]);
		expect(tables.map((row) => row.table_name)).toEqual(["notes"]);
	});
});

const createCard = defineOperation({
	name: "createCard",
	kind: "mutation",
	target: "workspace",
	right: "acme/board.card.create",
	input: z.object({ title: z.string() }),
	output: z.object({ id: z.string() }),
	execute: async () => ({ id: "card-1" }),
});

const listCards = defineOperation({
	name: "listCards",
	kind: "query",
	target: "workspace",
	right: "acme/board.card.read",
	input: z.object({}),
	output: z.object({ ids: z.array(z.string()) }),
	execute: async () => ({ ids: [] }),
});

const BOARD_RIGHTS: readonly RightDefinition[] = [
	{ name: "acme/board.card.create", defaultRoles: ["owner", "editor"] },
	{ name: "acme/board.card.read", defaultRoles: ["owner", "editor", "viewer"] },
	{ name: "acme/board.card.list", defaultRoles: [] },
];

describe("operations of plugins", () => {
	test("are registered under the plugin name and the name of the operation", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						rights: BOARD_RIGHTS,
						operations: [createCard, listCards],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect([
			plugins.operations.find("acme/board.createCard")?.name,
			plugins.operations.find("acme/board.listCards")?.name,
			plugins.operations.find("createCard"),
		]).toEqual(["acme/board.createCard", "acme/board.listCards", undefined]);
	});

	test("are registered with an MCP tool name of up to 64 characters", async () => {
		const longest = `createCard${"x".repeat(42)}`;

		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						rights: BOARD_RIGHTS,
						operations: [{ ...createCard, name: longest }],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.operations.find(`acme/board.${longest}`)?.name).toBe(
			`acme/board.${longest}`,
		);
	});

	test("are not registered for a plugin that is not loaded", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/missing": "^1.0.0" },
						},
						rights: BOARD_RIGHTS,
						operations: [createCard],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.operations.find("acme/board.createCard")).toBeUndefined();
	});

	test.each([
		[
			"an operation name declared twice",
			[createCard, listCards, { ...listCards, right: "acme/board.card.list" }],
			['"acme/board.listCards"', "more than once"],
		],
		[
			"an operation without a right",
			[{ ...createCard, right: undefined }],
			['"acme/board.createCard"', "exactly one right", 'plugin "acme/board"'],
		],
		[
			"an operation with several rights",
			[
				{
					...createCard,
					right: ["acme/board.card.create", "acme/board.card.edit"],
				},
			],
			['"acme/board.createCard"', "exactly one right", 'plugin "acme/board"'],
		],
		[
			"an operation with a right of another plugin",
			[{ ...createCard, right: "acme/chat.message.send" }],
			['"acme/board.createCard"', "exactly one right", 'plugin "acme/board"'],
		],
		[
			"an operation with a right its plugin does not declare",
			[{ ...createCard, right: "acme/board.card.archive" }],
			[
				'"acme/board.createCard"',
				'"acme/board.card.archive"',
				"declares in rights",
			],
		],
		[
			"an operation name that is not a verb and an object in camelCase",
			[{ ...createCard, name: "create-card" }],
			["operations[0].name", "camelCase"],
		],
		[
			"an operation whose MCP tool name would be longer than 64 characters",
			[{ ...createCard, name: `createCard${"x".repeat(43)}` }],
			[
				`"acme/board.createCard${"x".repeat(43)}"`,
				`"acme__board_createCard${"x".repeat(43)}"`,
				"64 characters",
			],
		],
		[
			"an operation of unknown kind",
			[{ ...createCard, kind: "command" }],
			['"acme/board.createCard"', "kind", '"query"', '"mutation"'],
		],
		[
			"an operation with an unknown target",
			[{ ...createCard, target: "instance" }],
			['"acme/board.createCard"', "target", '"object"', '"workspace"'],
		],
		[
			"an operation without an input schema",
			[{ ...createCard, input: { title: "string" } }],
			['"acme/board.createCard"', "input", "schema"],
		],
		[
			"an operation without an output schema",
			[{ ...createCard, output: undefined }],
			['"acme/board.createCard"', "output", "schema"],
		],
		[
			"an operation that cannot be executed",
			[{ ...createCard, execute: "INSERT" }],
			['"acme/board.createCard"', "execute function"],
		],
		[
			"an operation whose errors are not a record by code",
			[{ ...createCard, errors: ["card_archived"] }],
			['"acme/board.createCard"', "errors", "record"],
		],
		[
			"an operation with an error code that is not in snake_case",
			[
				{
					...createCard,
					errors: {
						CardArchived: { kind: "conflict", description: "archived" },
					},
				},
			],
			['"acme/board.createCard"', "errors", "lowercase letters"],
		],
		[
			"an operation with an error of unknown kind",
			[
				{
					...createCard,
					errors: {
						card_archived: { kind: "forbidden", description: "archived" },
					},
				},
			],
			['"acme/board.createCard"', "errors", '"conflict"'],
		],
		[
			"an operation with an error without a description",
			[{ ...createCard, errors: { card_archived: { kind: "conflict" } } }],
			['"acme/board.createCard"', "errors", "description"],
		],
		[
			"operations that are not a list",
			{ createCard },
			["operations must", "list"],
		],
		[
			"an operation that is not an object",
			["createCard"],
			["operations[0] must", "operation"],
		],
	])("rejects a plugin with %s", async (_case, operations, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						rights: BOARD_RIGHTS,
						operations,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
		expect(plugins.operations.find("acme/board.createCard")).toBeUndefined();
	});
});

describe("rights of plugins", () => {
	test.each([
		[
			"rights that are not a list",
			{ create: BOARD_RIGHTS[0] },
			["rights must", "list"],
		],
		[
			"a right of another plugin",
			[{ name: "acme/chat.message.send", defaultRoles: ["owner"] }],
			["rights[0]", 'plugin "acme/board"'],
		],
		[
			"a right without default roles",
			[{ name: "acme/board.card.create" }],
			[
				'"acme/board.card.create"',
				"default roles",
				'"owner", "editor", "viewer"',
			],
		],
		[
			"a right with a role that is no start role",
			[{ name: "acme/board.card.create", defaultRoles: ["admin"] }],
			[
				'"acme/board.card.create"',
				"default roles",
				'"owner", "editor", "viewer"',
			],
		],
		[
			"a right with a default role named twice",
			[{ name: "acme/board.card.create", defaultRoles: ["owner", "owner"] }],
			[
				'"acme/board.card.create"',
				"default roles",
				'"owner", "editor", "viewer"',
			],
		],
		[
			"a right declared twice",
			[
				{ name: "acme/board.card.create", defaultRoles: ["owner"] },
				{ name: "acme/board.card.create", defaultRoles: ["editor"] },
			],
			['"acme/board.card.create"', "more than once"],
		],
	])("rejects a plugin with %s", async (_case, rights, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						rights,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});
});

const COLUMN_WIDTH = {
	key: "columnWidth",
	schema: z.number().int().positive(),
	levels: ["workspace", "user"],
	default: 240,
};

describe("settings of plugins", () => {
	test.each([
		[
			"settings that are not a list",
			{ width: COLUMN_WIDTH },
			["settings must", "list"],
		],
		[
			"a setting whose key is no name in camelCase",
			[{ ...COLUMN_WIDTH, key: "column-width" }],
			["settings[0].key", "camelCase"],
		],
		[
			"a setting without a schema",
			[{ ...COLUMN_WIDTH, schema: { type: "number" } }],
			['"acme/board.columnWidth"', "schema", "JSON Schema"],
		],
		[
			"a setting whose schema does not describe itself as JSON Schema",
			[
				{
					...COLUMN_WIDTH,
					schema: {
						"~standard": {
							version: 1,
							vendor: "hand-made",
							validate: (value: unknown) => ({ value }),
						},
					},
				},
			],
			['"acme/board.columnWidth"', "schema", "JSON Schema"],
		],
		[
			"a setting whose schema cannot be described as JSON Schema",
			[{ ...COLUMN_WIDTH, schema: z.date(), default: 1 }],
			['"acme/board.columnWidth"', "cannot be described as JSON Schema"],
		],
		[
			"a setting without levels",
			[{ ...COLUMN_WIDTH, levels: [] }],
			['"acme/board.columnWidth"', "levels", '"instance", "workspace", "user"'],
		],
		[
			"a setting with a level that does not exist",
			[{ ...COLUMN_WIDTH, levels: ["acme/board"] }],
			['"acme/board.columnWidth"', "levels", '"instance", "workspace", "user"'],
		],
		[
			"a setting with a level named twice",
			[{ ...COLUMN_WIDTH, levels: ["user", "user"] }],
			['"acme/board.columnWidth"', "levels", '"instance", "workspace", "user"'],
		],
		[
			"a setting whose default its schema rejects",
			[{ ...COLUMN_WIDTH, default: -1 }],
			['"acme/board.columnWidth"', "default"],
		],
		[
			"a setting whose default is no JSON value",
			[{ ...COLUMN_WIDTH, schema: z.any(), default: () => 240 }],
			['"acme/board.columnWidth"', "JSON value", "default"],
		],
		[
			"a setting declared twice",
			[COLUMN_WIDTH, COLUMN_WIDTH],
			['"acme/board.columnWidth"', "more than once"],
		],
	])("rejects a plugin with %s", async (_case, settings, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						settings,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});
});

const cardCreated = defineEvent({
	plugin: "acme/board",
	name: "CardCreated",
	version: 1,
	payload: z.object({ cardId: z.string() }),
});

const countCard = defineEventSubscription({
	event: cardCreated,
	handle: async () => {},
});

const CARD_CREATED_CAPABILITY = "event:acme/board.CardCreated";

const statisticsCountingCards = packageOf(
	definePlugin({
		manifest: {
			name: "acme/statistics",
			capabilities: [eventSubscriptionCapability(cardCreated)],
		},
		subscriptions: [countCard],
	}),
);

describe("events of plugins", () => {
	test("are registered under the ID of the publishing plugin, with the subscriptions of the plugins that declare the capability", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						events: [cardCreated],
					}),
				),
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/statistics",
							capabilities: [eventSubscriptionCapability(cardCreated)],
						},
						subscriptions: [countCard],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/statistics"],
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.events.findEvent("acme/board.CardCreated")).toEqual(
			expect.objectContaining({ name: "acme/board.CardCreated", version: 1 }),
		);
		expect(plugins.events.findEvent("CardCreated")).toBeUndefined();
		expect(
			plugins.events
				.subscriptions()
				.map(({ subscriber, event }) => ({ subscriber, event })),
		).toEqual([
			{ subscriber: "acme/statistics", event: "acme/board.CardCreated" },
		]);
	});

	test("warns the operator of a subscription to an event that no active plugin declares, and loads the subscribing plugin all the same", async () => {
		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						events: [cardCreated],
					}),
				),
				statisticsCountingCards,
			],
			enabledPlugins: ["acme/statistics"],
		});

		expect(plugins.active).toEqual(["acme/statistics"]);
		expect(plugins.failures).toEqual([]);
		expect(entries.filter((entry) => entry.level === "warn")).toEqual([
			expect.objectContaining({
				message: "subscribed event not declared",
				subscriber: "acme/statistics",
				event: "acme/board.CardCreated",
			}),
		]);
	});

	test("does not warn of a subscription to an event that an active plugin declares", async () => {
		const { entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						events: [cardCreated],
					}),
				),
				statisticsCountingCards,
			],
			enabledPlugins: ["acme/board", "acme/statistics"],
		});

		expect(entries.filter((entry) => entry.level === "warn")).toEqual([]);
	});

	test("does not load a plugin that subscribes to an event without declaring the capability for it", async () => {
		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/statistics" },
						subscriptions: [countCard],
					}),
				),
			],
			enabledPlugins: ["acme/statistics"],
		});

		const failure: LoadFailure = {
			plugin: "acme/statistics",
			reason: "invalid_manifest",
			detail: naming(
				'"@workbench/plugin-statistics"',
				'"acme/board.CardCreated"',
				'"event:acme/board.CardCreated"',
				"manifest.capabilities",
			),
		};
		expect(plugins.active).toEqual([]);
		expect(plugins.failures).toEqual([failure]);
		expect(plugins.events.subscriptions()).toEqual([]);
		expect(entries).toContainEqual(
			expect.objectContaining({ message: "plugin not loaded", ...failure }),
		);
	});

	test("does not let the capability for one event cover the subscription to another", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/statistics",
							capabilities: ["event:acme/board.CardArchived"],
						},
						subscriptions: [countCard],
					}),
				),
			],
			enabledPlugins: ["acme/statistics"],
		});

		expect(plugins.failures).toEqual([
			expect.objectContaining({
				plugin: "acme/statistics",
				reason: "invalid_manifest",
				detail: naming(
					'"@workbench/plugin-statistics"',
					'capability "event:acme/board.CardCreated"',
				),
			}),
		]);
	});

	test("hands a subscribing plugin the event its capability names", async () => {
		const contexts: PluginContext[] = [];

		await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/statistics",
							capabilities: [CARD_CREATED_CAPABILITY],
						},
						subscriptions: [countCard],
						activate: (ctx) => {
							contexts.push(ctx);
						},
					}),
				),
			],
			enabledPlugins: ["acme/statistics"],
		});

		expect(contexts[0]?.capability(CARD_CREATED_CAPABILITY)).toEqual({
			event: "acme/board.CardCreated",
		});
	});

	test("registers neither events nor subscriptions of a plugin that is not loaded", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/missing": "^1.0.0" },
							capabilities: [CARD_CREATED_CAPABILITY],
						},
						events: [cardCreated],
						subscriptions: [countCard],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.events.findEvent("acme/board.CardCreated")).toBeUndefined();
		expect(plugins.events.subscriptions()).toEqual([]);
	});

	test.each([
		[
			"an event under the name of another plugin",
			{ events: [{ ...cardCreated, plugin: "acme/chat" }] },
			["events[0]", '"acme/board"', "plugin"],
		],
		[
			"an event name that is not in PascalCase",
			{ events: [{ ...cardCreated, name: "card-created" }] },
			["events[0].name", "PascalCase"],
		],
		[
			"an event without a version",
			{ events: [{ ...cardCreated, version: undefined }] },
			['"acme/board.CardCreated"', "version", "positive integer"],
		],
		[
			"an event with a version below 1",
			{ events: [{ ...cardCreated, version: 0 }] },
			['"acme/board.CardCreated"', "version", "positive integer"],
		],
		[
			"an event without a payload schema",
			{ events: [{ ...cardCreated, payload: { cardId: "string" } }] },
			['"acme/board.CardCreated"', "payload", "schema"],
		],
		[
			"an event declared twice",
			{ events: [cardCreated, { ...cardCreated, version: 2 }] },
			['"acme/board.CardCreated"', "declared more than once"],
		],
		[
			"events that are not a list",
			{ events: { cardCreated } },
			["events must", "list"],
		],
		[
			"an event that is not an object",
			{ events: ["CardCreated"] },
			["events[0] must", "event definition"],
		],
		[
			"a subscription to something that is not an event definition",
			{
				subscriptions: [{ event: "acme/board.CardCreated", handle: () => {} }],
			},
			["subscriptions[0].event must", "event definition"],
		],
		[
			"a subscription to an event whose plugin is not a plugin name",
			{
				subscriptions: [
					{ ...countCard, event: { ...cardCreated, plugin: "The Board" } },
				],
			},
			["subscriptions[0].event.plugin", "publishing plugin"],
		],
		[
			"a subscription to an event whose name is not in PascalCase",
			{
				subscriptions: [
					{ ...countCard, event: { ...cardCreated, name: "card-created" } },
				],
			},
			["subscriptions[0].event.name", "PascalCase"],
		],
		[
			"a subscription without a handler",
			{ subscriptions: [{ event: cardCreated }] },
			['"acme/board.CardCreated"', "handle function"],
		],
		[
			"two subscriptions to the same event",
			{ subscriptions: [countCard, countCard] },
			['"acme/board.CardCreated"', "subscribed to more than once"],
		],
		[
			"subscriptions that are not a list",
			{ subscriptions: { countCard } },
			["subscriptions must", "list"],
		],
		[
			"a subscription that is not an object",
			{ subscriptions: ["acme/board.CardCreated"] },
			["subscriptions[0] must", "event subscription"],
		],
		[
			"an event capability that names no event",
			{ manifest: { name: "acme/board", capabilities: ["event:acme/board"] } },
			["manifest.capabilities", '"event:acme/board"', "does not offer"],
		],
	])("rejects a plugin with %s", async (_case, declared, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: {
							name: "acme/board",
							capabilities: [CARD_CREATED_CAPABILITY],
						},
						...declared,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});
});

const archiveCards = defineJob({
	name: "archiveCards",
	payload: z.object({ boardId: z.string() }),
	maxAttempts: 5,
	run: async () => {},
});

describe("jobs of a plugin", () => {
	test("registers the jobs of an active plugin under the name of the plugin", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						jobs: [archiveCards],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.jobs.find("acme/board.archiveCards")).toEqual(
			expect.objectContaining({ name: "acme/board.archiveCards" }),
		);
		expect(plugins.jobs.find("archiveCards")).toBeUndefined();
	});

	test("knows the version and the Job-Klasse of the plugin that declares a job", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board", jobClass: "heavy" },
						jobs: [archiveCards],
					}),
					"2.1.0",
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.jobs.pluginOf("acme/board.archiveCards")).toEqual({
			name: "acme/board",
			version: "2.1.0",
			jobClass: "heavy",
		});
	});

	test("knows no Job-Klasse of a plugin whose manifest suggests none", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						jobs: [archiveCards],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.jobs.pluginOf("acme/board.archiveCards")).toEqual({
			name: "acme/board",
			version: "1.0.0",
			jobClass: null,
		});
	});

	test("registers no job of a plugin that is not loaded", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/board",
							requires: { "acme/missing": "^1.0.0" },
						},
						jobs: [archiveCards],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.jobs.find("acme/board.archiveCards")).toBeUndefined();
	});

	test.each([
		[
			"a job name that is not in camelCase",
			{ jobs: [{ ...archiveCards, name: "archive-cards" }] },
			["jobs[0].name", "camelCase"],
		],
		[
			"a job without a payload schema",
			{ jobs: [{ ...archiveCards, payload: { boardId: "string" } }] },
			['"acme/board.archiveCards"', "payload", "schema"],
		],
		[
			"a job without a limit of its attempts",
			{ jobs: [{ ...archiveCards, maxAttempts: undefined }] },
			['"acme/board.archiveCards"', "maxAttempts", "1 to 25"],
		],
		[
			"a job with no attempt at all",
			{ jobs: [{ ...archiveCards, maxAttempts: 0 }] },
			['"acme/board.archiveCards"', "maxAttempts", "1 to 25"],
		],
		[
			"a job with more attempts than the queue allows",
			{ jobs: [{ ...archiveCards, maxAttempts: 26 }] },
			['"acme/board.archiveCards"', "maxAttempts", "1 to 25"],
		],
		[
			"a job without a run function",
			{ jobs: [{ ...archiveCards, run: undefined }] },
			['"acme/board.archiveCards"', "run function"],
		],
		[
			"a job declared twice",
			{ jobs: [archiveCards, archiveCards] },
			['"acme/board.archiveCards"', "more than once"],
		],
		[
			"jobs that are not a list",
			{ jobs: { archiveCards } },
			["jobs must", "list"],
		],
		[
			"a job that is not an object",
			{ jobs: ["archiveCards"] },
			["jobs[0] must", "job definition"],
		],
	])("rejects a plugin with %s", async (_case, declared, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						...declared,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});
});

const sendDigest = defineCronJob({
	name: "sendDigest",
	schedule: "0 7 * * 1-5",
	maxAttempts: 3,
	run: async () => {},
});

describe("cron jobs of a plugin", () => {
	test("registers the cron jobs of an active plugin under the name of the plugin, beside its jobs", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						jobs: [archiveCards],
						cronJobs: [sendDigest],
					}),
				),
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([]);
		expect(plugins.jobs.names()).toEqual(
			expect.arrayContaining([
				"acme/board.archiveCards",
				"acme/board.sendDigest",
			]),
		);
		expect(plugins.jobs.cronJobs().map((job) => job.name)).toContain(
			"acme/board.sendDigest",
		);
		expect(plugins.jobs.cronJobs().map((job) => job.name)).not.toContain(
			"acme/board.archiveCards",
		);
	});

	test.each([
		[
			"a cron job name that is not in camelCase",
			{ cronJobs: [{ ...sendDigest, name: "send-digest" }] },
			["cronJobs[0].name", "camelCase"],
		],
		[
			"a cron job without a schedule",
			{ cronJobs: [{ ...sendDigest, schedule: undefined }] },
			['"acme/board.sendDigest"', "schedule", "five fields"],
		],
		[
			"a cron job whose schedule names an hour that does not exist",
			{ cronJobs: [{ ...sendDigest, schedule: "0 24 * * *" }] },
			['"acme/board.sendDigest"', 'hour "24"', "0 to 23"],
		],
		[
			"a cron job whose schedule never falls due",
			{ cronJobs: [{ ...sendDigest, schedule: "0 0 30 2 *" }] },
			['"acme/board.sendDigest"', "never falls due"],
		],
		[
			"a cron job without a limit of its attempts",
			{ cronJobs: [{ ...sendDigest, maxAttempts: undefined }] },
			['"acme/board.sendDigest"', "maxAttempts", "1 to 25"],
		],
		[
			"a cron job without a run function",
			{ cronJobs: [{ ...sendDigest, run: undefined }] },
			['"acme/board.sendDigest"', "run function"],
		],
		[
			"a cron job declared twice",
			{ cronJobs: [sendDigest, sendDigest] },
			['"acme/board.sendDigest"', "more than once"],
		],
		[
			"a cron job under the name of one of its jobs",
			{
				jobs: [archiveCards],
				cronJobs: [{ ...sendDigest, name: "archiveCards" }],
			},
			'job "acme/board.archiveCards" is declared more than once',
		],
		[
			"cron jobs that are not a list",
			{ cronJobs: { sendDigest } },
			["cronJobs must", "list"],
		],
		[
			"a cron job that is not an object",
			{ cronJobs: ["sendDigest"] },
			["cronJobs[0] must", "cron job definition"],
		],
		[
			"link types that are not a list",
			{ linkTypes: { name: "acme/board.blocks" } },
			["linkTypes must", "list"],
		],
		[
			"a link type named for another plugin",
			{ linkTypes: [{ name: "acme/other.blocks" }] },
			["linkTypes[0]", 'link type of plugin "acme/board"'],
		],
		[
			"a link type that is not in kebab-case",
			{ linkTypes: [{ name: "acme/board.derivedFrom" }] },
			["linkTypes[0]", '"acme/board.derived-from"'],
		],
		[
			"a link type declared twice",
			{
				linkTypes: [
					{ name: "acme/board.blocks" },
					{ name: "acme/board.blocks" },
				],
			},
			'link type "acme/board.blocks" is declared more than once',
		],
		[
			"overrides that are not a list",
			{
				overrides: {
					kind: "view",
					target: "acme/notes.list",
					replacement: "cards",
				},
			},
			["overrides must", "list"],
		],
		[
			"an override of a kind other than view or command",
			{
				overrides: [
					{ kind: "layout", target: "acme/notes.list", replacement: "cards" },
				],
			},
			["overrides[0]", '"view" or "command"'],
		],
		[
			"an override whose target names no plugin",
			{
				overrides: [{ kind: "view", target: "list", replacement: "cards" }],
			},
			["overrides[0]", "target", '"workbench/reference.overview"'],
		],
		[
			"an override of a command of the core",
			{
				overrides: [
					{ kind: "command", target: "core.resetLayout", replacement: "reset" },
				],
			},
			["overrides[0]", "target", '"workbench/reference.overview"'],
		],
		[
			"an override of its own view",
			{
				overrides: [
					{ kind: "view", target: "acme/board.list", replacement: "cards" },
				],
			},
			["overrides[0]", "another plugin"],
		],
		[
			"an override whose replacement is not in camelCase",
			{
				overrides: [
					{ kind: "view", target: "acme/notes.list", replacement: "Cards" },
				],
			},
			["overrides[0]", "replacement", "camelCase"],
		],
		[
			"two overrides of the same view",
			{
				overrides: [
					{ kind: "view", target: "acme/notes.list", replacement: "cards" },
					{ kind: "view", target: "acme/notes.list", replacement: "board" },
				],
			},
			'the view "acme/notes.list" is overridden more than once',
		],
		[
			"more than 50 overrides",
			{
				overrides: Array.from({ length: 51 }, (_, position) => ({
					kind: "command",
					target: `acme/notes.command${position}`,
					replacement: "cards",
				})),
			},
			["at most 50 overrides"],
		],
	])("rejects a plugin with %s", async (_case, declared, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						...declared,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});
});

describe("services of a plugin", () => {
	const issueProvider = { plugin: "acme/issues", name: "IssueProvider" };
	const provider = { forge: () => "GitHub" };

	test.each([
		[
			"services that are not a list",
			{ services: { contract: issueProvider, implementation: provider } },
			["services must", "list"],
		],
		[
			"a service that names no plugin in its contract",
			{
				services: [
					{ contract: { name: "IssueProvider" }, implementation: provider },
				],
			},
			["services[0]", "plugin ID"],
		],
		[
			"a service contract that is not in PascalCase",
			{
				services: [
					{
						contract: { ...issueProvider, name: "issue-provider" },
						implementation: provider,
					},
				],
			},
			["services[0]", "PascalCase"],
		],
		[
			"a service without an implementation",
			{ services: [{ contract: issueProvider }] },
			["services[0]", "object as its implementation"],
		],
		[
			"a service contract implemented twice",
			{
				services: [
					{ contract: issueProvider, implementation: provider },
					{ contract: issueProvider, implementation: provider },
				],
			},
			[
				'service contract "acme/issues.IssueProvider" is implemented more than once',
			],
		],
	])("rejects a plugin with %s", async (_case, declared, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-github",
					pluginId: "acme/github",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/github" },
						...declared,
					}),
				},
			],
			enabledPlugins: ["acme/github"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/github",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-github"', ...facts),
			},
		]);
	});

	test("are not offered by a plugin that is not loaded", async () => {
		const contract = defineServiceContract<typeof provider>(issueProvider);
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/github",
							requires: { "acme/missing": "^1.0.0" },
						},
						services: [implementService(contract, provider)],
					}),
				),
			],
			enabledPlugins: ["acme/github"],
		});

		expect(plugins.services.implementationsOf(contract)).toEqual([]);
	});
});

describe("extension points and contributions of a plugin", () => {
	const cardColors = defineExtensionPoint({
		plugin: "acme/board",
		name: "cardColors",
		schema: z.object({ hex: z.string() }),
	});

	test.each([
		[
			"extension points that are not a list",
			{ extensionPoints: cardColors },
			["extensionPoints must", "list"],
		],
		[
			"an extension point of another plugin",
			{ extensionPoints: [{ ...cardColors, plugin: "acme/themes" }] },
			["extensionPoints[0]", 'extension point of plugin "acme/board"'],
		],
		[
			"an extension point whose key is not in camelCase",
			{ extensionPoints: [{ ...cardColors, name: "card-colors" }] },
			["extensionPoints[0]", "camelCase"],
		],
		[
			"an extension point without a schema",
			{ extensionPoints: [{ ...cardColors, schema: { hex: "string" } }] },
			["extensionPoints[0]", "Standard Schema"],
		],
		[
			"an extension point declared twice",
			{ extensionPoints: [cardColors, cardColors] },
			['extension point "acme/board.cardColors" is declared more than once'],
		],
		[
			"contributions that are not a list",
			{ contributions: contribute(cardColors, { hex: "#000000" }) },
			["contributions must", "list"],
		],
		[
			"a contribution that names no extension point",
			{ contributions: [{ value: { hex: "#000000" } }] },
			["contributions[0]", "extension point"],
		],
		[
			"a contribution to an extension point without a plugin ID",
			{
				contributions: [
					{
						extensionPoint: { name: "cardColors" },
						value: { hex: "#000000" },
					},
				],
			},
			["contributions[0]", "plugin ID"],
		],
	])("rejects a plugin with %s", async (_case, declared, facts) => {
		const { plugins } = await start({
			packages: [
				{
					packageName: "@workbench/plugin-board",
					pluginId: "acme/board",
					version: "1.0.0",
					loadDefinition: async () => ({
						manifest: { name: "acme/board" },
						...declared,
					}),
				},
			],
			enabledPlugins: ["acme/board"],
		});

		expect(plugins.failures).toEqual([
			{
				plugin: "acme/board",
				reason: "invalid_manifest",
				detail: naming('"@workbench/plugin-board"', ...facts),
			},
		]);
	});

	test("rejects a contribution whose schema throws and loads the contributing plugin", async () => {
		const failing = defineExtensionPoint({
			plugin: "acme/board",
			name: "cardColors",
			schema: {
				"~standard": {
					version: 1,
					vendor: "acme",
					validate: () => {
						throw new Error("the schema is broken");
					},
				},
			},
		});

		const { plugins, entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						extensionPoints: [failing],
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/themes" },
						contributions: [contribute(failing, { hex: "#000000" })],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/themes"],
		});

		expect(plugins.active).toEqual(["acme/board", "acme/themes"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "contribution rejected",
				plugin: "acme/themes",
				extensionPoint: "acme/board.cardColors",
				reason: "invalid_contribution",
				detail: naming("the schema is broken"),
				error: expect.objectContaining({ message: "the schema is broken" }),
			}),
		);
	});

	test("checks a contribution against the schema of the declaring plugin, not the one the contributing plugin knows", async () => {
		const known = defineExtensionPoint({
			...cardColors,
			schema: z.object({ hex: z.string() }),
		});
		const declared = defineExtensionPoint({
			...cardColors,
			schema: z.object({ hex: z.string().regex(/^#[0-9a-f]{6}$/) }),
		});

		const { entries } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						extensionPoints: [declared],
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/themes" },
						contributions: [contribute(known, { hex: "sky blue" })],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/themes"],
		});

		expect(entries).toContainEqual(
			expect.objectContaining({
				message: "contribution rejected",
				plugin: "acme/themes",
				reason: "invalid_contribution",
			}),
		);
	});

	test("drops the contributions of a plugin that is not loaded", async () => {
		const { plugins } = await start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						extensionPoints: [cardColors],
					}),
				),
				packageOf(
					definePlugin({
						manifest: {
							name: "acme/themes",
							requires: { "acme/missing": "^1.0.0" },
						},
						contributions: [contribute(cardColors, { hex: "#000000" })],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/themes"],
		});

		expect(
			await plugins.contributions.contributionsTo("acme/board", cardColors),
		).toEqual([]);
	});
});

describe("a contribution whose check does not finish", () => {
	test("is rejected after the hook timeout, and the plugins start all the same", async () => {
		const timers = manualTimer();
		const checking = Promise.withResolvers<void>();
		const hangingColors = defineExtensionPoint({
			plugin: "acme/board",
			name: "cardColors",
			schema: {
				"~standard": {
					version: 1,
					vendor: "acme",
					validate: () => {
						checking.resolve();
						return new Promise<never>(() => {});
					},
				},
			},
		});

		const starting = start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						extensionPoints: [hangingColors],
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/themes" },
						contributions: [contribute(hangingColors, { hex: "#000000" })],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/themes"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await checking.promise;
		timers.expire();
		const { plugins, entries } = await starting;

		expect(plugins.active).toEqual(["acme/board", "acme/themes"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "contribution rejected",
				plugin: "acme/themes",
				extensionPoint: "acme/board.cardColors",
				reason: "contribution_timed_out",
				detail: naming('"acme/themes"', '"acme/board.cardColors"', "5000 ms"),
			}),
		);
		expect(
			await plugins.contributions.contributionsTo("acme/board", hangingColors),
		).toEqual([]);
	});

	test("are all rejected once a single hook timeout elapses, however many hang", async () => {
		const timers = manualTimer();
		const checking = Promise.withResolvers<void>();
		const hangingColors = defineExtensionPoint({
			plugin: "acme/board",
			name: "cardColors",
			schema: {
				"~standard": {
					version: 1,
					vendor: "acme",
					validate: () => {
						checking.resolve();
						return new Promise<never>(() => {});
					},
				},
			},
		});
		const starting = start({
			packages: [
				packageOf(
					definePlugin({
						manifest: { name: "acme/board" },
						extensionPoints: [hangingColors],
					}),
				),
				packageOf(
					definePlugin({
						manifest: { name: "acme/themes" },
						contributions: [
							contribute(hangingColors, { hex: "#000000" }),
							contribute(hangingColors, { hex: "#ffffff" }),
						],
					}),
				),
			],
			enabledPlugins: ["acme/board", "acme/themes"],
			hookTimeout: { ms: 5000, setTimer: timers.setTimer },
		});
		await checking.promise;
		const furtherHookTimeout = timers
			.set()
			.then(() =>
				Promise.reject(
					new Error("a further hook timeout started after the first elapsed"),
				),
			);

		while (timers.isPending()) timers.expire();
		const { plugins, entries } = await Promise.race([
			starting,
			furtherHookTimeout,
		]);

		expect(plugins.active).toEqual(["acme/board", "acme/themes"]);
		expect(
			entries.filter(
				(entry) =>
					entry.message === "contribution rejected" &&
					entry.reason === "contribution_timed_out",
			),
		).toHaveLength(2);
	});
});
