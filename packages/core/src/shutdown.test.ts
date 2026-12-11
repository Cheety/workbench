import { describe, expect, test } from "bun:test";
import {
	DATABASE_CAPABILITY,
	definePlugin,
	type PluginDefinition,
} from "@workbench/sdk";
import { createInstanceStart } from "./instance-start.ts";
import {
	type MigrateSchemas,
	type RunningPlugins,
	startPlugins,
} from "./kernel.ts";
import type { Logger } from "./logger.ts";
import { pluginSchemaName } from "./plugin-id.ts";
import { type PollLoop, startPollLoop } from "./poll-loop.ts";
import type { CoreSchemaMigration } from "./schema-migrations.ts";
import {
	type RunningInstance,
	reportFailedStart,
	shutDown,
	shutDownInstance,
} from "./shutdown.ts";
import { OFFLINE_SOURCES } from "./testing/fake-source.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";

function laterTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

type Loops = Pick<RunningInstance, "eventDelivery" | "jobQueue">;

const STOPPED_LOOP: Pick<PollLoop, "stop"> = { stop: async () => {} };

const STOPPED_REALTIME: RunningInstance["realtime"] = { stop: async () => {} };

const LOOPS: readonly [
	string,
	string,
	(loop: Pick<PollLoop, "stop">) => Loops,
][] = [
	[
		"event delivery",
		"event delivery failed",
		(loop) => ({ eventDelivery: loop, jobQueue: STOPPED_LOOP }),
	],
	[
		"job queue",
		"job queue failed",
		(loop) => ({ eventDelivery: STOPPED_LOOP, jobQueue: loop }),
	],
];

function loopWithPassRunning(
	pass: Promise<void>,
	failureMessage: string,
	journal: string[],
	logger: Logger,
): PollLoop {
	const loop = startPollLoop({
		run: (stopSignal) => {
			journal.push("pass began");
			stopSignal.addEventListener("abort", () => {
				journal.push("pass told to stop");
			});
			return pass;
		},
		failureMessage,
		pollIntervalMs: 1_000,
		setTimer: manualTimer().setTimer,
		logger,
	});
	loop.wake();
	return loop;
}

function startedPlugins(
	definitions: readonly PluginDefinition[],
	logger: Logger,
	migrateSchemas: MigrateSchemas = async () => ({
		stopped: false,
		outcomes: [],
	}),
): Promise<RunningPlugins> {
	return startPlugins({
		discover: async () => ({
			packages: definitions.map((definition) => ({
				packageName: `@workbench/plugin-${definition.manifest.name}`,
				pluginId: definition.manifest.name,
				version: "1.0.0",
				loadDefinition: async () => definition,
			})),
			unreadable: [],
			rejected: [],
		}),
		enabledPlugins: definitions.map((definition) => definition.manifest.name),
		capabilityProviders: {},
		migrateSchemas,
		hookTimeout: { ms: 10_000, setTimer: manualTimer().setTimer },
		sources: OFFLINE_SOURCES,
		secretsKey: testSecretsKey(),
		workbenchVersion: WORKBENCH_VERSION,
		logger,
	});
}

describe("shutdown", () => {
	test("exits with 0 and logs nothing when the server stops", async () => {
		const { logger, entries } = recordingLogger();

		const exitCode = await shutDown({ stop: async () => {} }, logger);

		expect(exitCode).toBe(0);
		expect(entries).toEqual([]);
	});

	test("exits with 1 and one log entry without internals when the server fails to stop", async () => {
		const { logger, entries } = recordingLogger();
		const failure = Object.assign(new Error("s3cr3t-detail"), {
			code: "ECONNRESET",
		});

		const exitCode = await shutDown(
			{ stop: () => Promise.reject(failure) },
			logger,
		);

		expect(exitCode).toBe(1);
		expect(entries).toEqual([
			{
				time: "2026-11-26T08:00:00.000Z",
				level: "error",
				message: "server failed to stop",
				reason: "ECONNRESET",
			},
		]);
	});

	test("reports an unknown reason when the failure carries no system error code", async () => {
		const { logger, entries } = recordingLogger();

		const exitCode = await shutDown(
			{ stop: () => Promise.reject("s3cr3t-detail") },
			logger,
		);

		expect(exitCode).toBe(1);
		expect(entries).toEqual([
			expect.objectContaining({
				message: "server failed to stop",
				reason: "unknown",
			}),
		]);
	});

	test("describes the thrown error when the failure carries no system error code", async () => {
		const { logger, entries } = recordingLogger();

		await shutDown(
			{ stop: () => Promise.reject(new TypeError("stop is not a function")) },
			logger,
		);

		expect(entries).toEqual([
			expect.objectContaining({
				message: "server failed to stop",
				reason: "unknown",
				error: expect.objectContaining({
					name: "TypeError",
					message: "stop is not a function",
					stack: expect.stringContaining("shutdown.test.ts"),
				}),
			}),
		]);
	});
});

describe("instance shutdown", () => {
	test("stops the server, then the event delivery, the job queue and the realtime notifications, deactivates the plugins, closes the database connections and exits with 0", async () => {
		const { logger } = recordingLogger();
		const journal: string[] = [];

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: {
					stop: async () => {
						journal.push("realtime notifications stopped");
					},
				},
				eventDelivery: {
					stop: async () => {
						journal.push("event delivery stopped");
					},
				},
				jobQueue: {
					stop: async () => {
						journal.push("job queue stopped");
					},
				},
				database: {
					close: async () => {
						journal.push("database closed");
					},
				},
				server: {
					stop: async () => {
						journal.push("server stopped");
					},
				},
				plugins: {
					deactivate: async () => {
						journal.push("plugins deactivated");
						return "clean";
					},
				},
			},
			logger,
		);

		expect(exitCode).toBe(0);
		expect(journal).toEqual([
			"server stopped",
			"event delivery stopped",
			"job queue stopped",
			"realtime notifications stopped",
			"plugins deactivated",
			"database closed",
		]);
	});

	test("reports it, exits with 1 and still closes the database when the realtime notifications fail to stop", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: { stop: () => Promise.reject(new Error("unlisten failed")) },
				eventDelivery: STOPPED_LOOP,
				jobQueue: STOPPED_LOOP,
				database: {
					close: async () => {
						journal.push("database closed");
					},
				},
				server: { stop: async () => {} },
				plugins: { deactivate: async () => "clean" },
			},
			logger,
		);

		expect([exitCode, journal, entries]).toEqual([
			1,
			["database closed"],
			[
				expect.objectContaining({
					level: "error",
					message: "realtime notifications failed to stop",
					error: expect.objectContaining({ message: "unlisten failed" }),
				}),
			],
		]);
	});

	test("reports it and exits with 1 when the database connections fail to close", async () => {
		const { logger, entries } = recordingLogger();

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: () => Promise.reject(new Error("socket hang")) },
				server: { stop: async () => {} },
				plugins: { deactivate: async () => "clean" },
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(entries).toEqual([
			expect.objectContaining({
				level: "error",
				message: "database connections failed to close",
				error: expect.objectContaining({ message: "socket hang" }),
			}),
		]);
	});

	test.each(LOOPS)(
		"waits for a pass of the %s that is still running, tells it to stop, then deactivates the plugins and closes the database",
		async (_loop, failureMessage, placed) => {
			const { logger } = recordingLogger();
			const journal: string[] = [];
			const pass = Promise.withResolvers<void>();
			const loop = loopWithPassRunning(
				pass.promise,
				failureMessage,
				journal,
				logger,
			);

			const shuttingDown = shutDownInstance(
				{
					stopStartingPlugins: () => {},
					realtime: STOPPED_REALTIME,
					...placed(loop),
					database: {
						close: async () => {
							journal.push("database closed");
						},
					},
					server: { stop: async () => {} },
					plugins: {
						deactivate: async () => {
							journal.push("plugins deactivated");
							return "clean";
						},
					},
				},
				logger,
			);
			await laterTurn();
			journal.push("pass finished");
			pass.resolve();
			const exitCode = await shuttingDown;

			expect(exitCode).toBe(0);
			expect(journal).toEqual([
				"pass began",
				"pass told to stop",
				"pass finished",
				"plugins deactivated",
				"database closed",
			]);
		},
	);

	test.each(LOOPS)(
		"logs a pass of the %s that fails while stopping as a failed pass, and still deactivates the plugins and closes the database",
		async (_loop, failureMessage, placed) => {
			const { logger, entries } = recordingLogger();
			const journal: string[] = [];
			const pass = Promise.withResolvers<void>();
			const loop = loopWithPassRunning(
				pass.promise,
				failureMessage,
				journal,
				logger,
			);

			const shuttingDown = shutDownInstance(
				{
					stopStartingPlugins: () => {},
					realtime: STOPPED_REALTIME,
					...placed(loop),
					database: {
						close: async () => {
							journal.push("database closed");
						},
					},
					server: { stop: async () => {} },
					plugins: {
						deactivate: async () => {
							journal.push("plugins deactivated");
							return "clean";
						},
					},
				},
				logger,
			);
			await laterTurn();
			pass.reject(new Error("connection refused"));
			const exitCode = await shuttingDown;

			expect(exitCode).toBe(0);
			expect(journal).toEqual([
				"pass began",
				"pass told to stop",
				"plugins deactivated",
				"database closed",
			]);
			expect(entries).toEqual([
				expect.objectContaining({
					level: "error",
					message: failureMessage,
					error: expect.objectContaining({ message: "connection refused" }),
				}),
			]);
		},
	);

	test.each(LOOPS)(
		"reports a defect that makes stopping the %s fail, exits with 1 and still deactivates the plugins and closes the database",
		async (loopName, _failureMessage, placed) => {
			const { logger, entries } = recordingLogger();
			const journal: string[] = [];

			const exitCode = await shutDownInstance(
				{
					stopStartingPlugins: () => {},
					realtime: STOPPED_REALTIME,
					...placed({
						stop: () => Promise.reject(new TypeError("poll loop defect")),
					}),
					database: {
						close: async () => {
							journal.push("database closed");
						},
					},
					server: { stop: async () => {} },
					plugins: {
						deactivate: async () => {
							journal.push("plugins deactivated");
							return "clean";
						},
					},
				},
				logger,
			);

			expect(exitCode).toBe(1);
			expect(journal).toEqual(["plugins deactivated", "database closed"]);
			expect(entries).toEqual([
				expect.objectContaining({
					level: "error",
					message: `${loopName} failed to stop`,
					error: expect.objectContaining({ message: "poll loop defect" }),
				}),
			]);
		},
	);

	test("exits with 1 and still closes the database when a plugin fails to deactivate", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];
		const plugins = await startedPlugins(
			[
				definePlugin({
					manifest: { name: "acme/notes" },
					deactivate: async () => {
						throw new Error("file handle leaked");
					},
				}),
			],
			logger,
		);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: STOPPED_LOOP,
				jobQueue: STOPPED_LOOP,
				database: {
					close: async () => {
						journal.push("database closed");
					},
				},
				server: { stop: async () => {} },
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["database closed"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "plugin failed to deactivate",
				plugin: "acme/notes",
				error: expect.objectContaining({ message: "file handle leaked" }),
			}),
		);
	});

	test("deactivates the plugins even when the server fails to stop", async () => {
		const { logger } = recordingLogger();
		const journal: string[] = [];

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: { stop: () => Promise.reject(new Error("stuck")) },
				plugins: {
					deactivate: async () => {
						journal.push("plugins deactivated");
						return "clean";
					},
				},
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["plugins deactivated"]);
	});

	test("waits for plugins that are still starting and deactivates them", async () => {
		const { logger } = recordingLogger();
		const journal: string[] = [];
		const starting = Promise.withResolvers<{
			deactivate: () => Promise<"clean">;
		}>();

		const shuttingDown = shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: {
					stop: async () => {
						journal.push("server stopped");
					},
				},
				plugins: starting.promise,
			},
			logger,
		);
		await laterTurn();
		journal.push("plugins started");
		starting.resolve({
			deactivate: async () => {
				journal.push("plugins deactivated");
				return "clean";
			},
		});
		const exitCode = await shuttingDown;

		expect(exitCode).toBe(0);
		expect(journal).toEqual([
			"plugins started",
			"server stopped",
			"plugins deactivated",
		]);
	});

	test("stops the server and exits with 1 when the plugins it waits for fail to start", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];
		const starting =
			Promise.withResolvers<Pick<RunningPlugins, "deactivate">>();

		const shuttingDown = shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: {
					stop: async () => {
						journal.push("server stopped");
					},
				},
				plugins: reportFailedStart(starting.promise, logger),
			},
			logger,
		);
		await laterTurn();
		journal.push("start failed");
		starting.reject(new TypeError("kernel defect"));
		const exitCode = await shuttingDown;

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["start failed", "server stopped"]);
		expect(entries).toEqual([
			expect.objectContaining({
				level: "error",
				message: "plugins failed to start",
				error: expect.objectContaining({ message: "kernel defect" }),
			}),
		]);
	});

	test("reports a defect in the kernel that makes deactivating the plugins fail as a whole and exits with 1", async () => {
		const { logger, entries } = recordingLogger();

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: { stop: async () => {} },
				plugins: {
					deactivate: () => Promise.reject(new TypeError("kernel defect")),
				},
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(entries).toEqual([
			expect.objectContaining({
				level: "error",
				message: "plugins failed to shut down",
				error: expect.objectContaining({ message: "kernel defect" }),
			}),
		]);
	});

	test("tells plugins that are still starting to stop before it waits for them", async () => {
		const { logger } = recordingLogger();
		const journal: string[] = [];
		const starting = Promise.withResolvers<{
			deactivate: () => Promise<"clean">;
		}>();

		const exitCode = await shutDownInstance(
			{
				database: { close: async () => {} },
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				realtime: STOPPED_REALTIME,
				stopStartingPlugins: () => {
					journal.push("start told to stop");
					setImmediate(() => {
						journal.push("start settled");
						starting.resolve({
							deactivate: async () => {
								journal.push("plugins deactivated");
								return "clean";
							},
						});
					});
				},
				server: {
					stop: async () => {
						journal.push("server stopped");
					},
				},
				plugins: starting.promise,
			},
			logger,
		);

		expect(exitCode).toBe(0);
		expect(journal).toEqual([
			"start told to stop",
			"start settled",
			"server stopped",
			"plugins deactivated",
		]);
	});
});

describe("failed plugin start", () => {
	test("is reported when it fails, without waiting for a shutdown", async () => {
		const { logger, entries } = recordingLogger();

		await reportFailedStart(
			Promise.reject(new TypeError("kernel defect")),
			logger,
		);

		expect(entries).toEqual([
			expect.objectContaining({
				level: "error",
				message: "plugins failed to start",
				error: {
					name: "TypeError",
					message: "kernel defect",
					stack: expect.stringContaining("shutdown.test.ts"),
				},
			}),
		]);
	});

	test("is not reported a second time by the shutdown, which exits with 1", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];
		const plugins = reportFailedStart(
			Promise.reject(new TypeError("kernel defect")),
			logger,
		);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: {
					stop: async () => {
						journal.push("server stopped");
					},
				},
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["server stopped"]);
		expect(entries.map((entry) => entry.message)).toEqual([
			"plugins failed to start",
		]);
	});

	test("of an instance is logged once, and the shutdown exits with 1", async () => {
		const { logger, entries } = recordingLogger();
		const instance = createInstanceStart(
			{
				waitForDatabase: async () => "reachable",
				migrateCoreSchema: async () => "migrated",
				startPlugins: () => Promise.reject(new Error("ENOSPC")),
				providePluginServiceAccounts: async () => {},
			},
			logger,
		);
		const plugins = reportFailedStart(instance.run(), logger);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: instance.stop,
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: { stop: async () => {} },
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(entries).toEqual([
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "plugins_not_started",
				error: expect.objectContaining({ message: "ENOSPC" }),
			}),
		]);
	});

	test("reports nothing when plugins started, and the shutdown exits with 0 once they deactivated cleanly", async () => {
		const { logger, entries } = recordingLogger();
		const plugins = reportFailedStart(
			Promise.resolve({ deactivate: async () => "clean" as const }),
			logger,
		);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: () => {},
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: { close: async () => {} },
				server: { stop: async () => {} },
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(0);
		expect(entries).toEqual([]);
	});
});

describe("failed core schema migration", () => {
	test.each<
		[string, () => Promise<CoreSchemaMigration>, Record<string, unknown>]
	>([
		["a core migration fails", async () => "not_migrated", {}],
		[
			"the core migration cannot run",
			() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
			{
				error: expect.objectContaining({
					message: "connect ECONNREFUSED 127.0.0.1:5432",
				}),
			},
		],
	])(
		"of an instance is logged once, and the shutdown exits with 1 when %s",
		async (_, migrateCoreSchema, details) => {
			const { logger, entries } = recordingLogger();
			const instance = createInstanceStart(
				{
					waitForDatabase: async () => "reachable",
					migrateCoreSchema,
					startPlugins: () =>
						Promise.reject(new Error("should not start plugins")),
					providePluginServiceAccounts: async () => {},
				},
				logger,
			);
			const plugins = reportFailedStart(instance.run(), logger);

			const exitCode = await shutDownInstance(
				{
					stopStartingPlugins: instance.stop,
					realtime: STOPPED_REALTIME,
					eventDelivery: { stop: async () => {} },
					jobQueue: { stop: async () => {} },
					database: { close: async () => {} },
					server: { stop: async () => {} },
					plugins,
				},
				logger,
			);

			expect(exitCode).toBe(1);
			expect(entries).toEqual([
				expect.objectContaining({
					level: "error",
					message: "instance failed to start",
					reason: "core_schema_not_migrated",
					...details,
				}),
			]);
		},
	);
});

describe("failed plugin schema migration", () => {
	test("of an instance is logged once, and the shutdown deactivates the started plugins and exits with 1", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];
		const instance = createInstanceStart(
			{
				waitForDatabase: async () => "reachable",
				migrateCoreSchema: async () => "migrated",
				startPlugins: async () => ({
					...(await startedPlugins(
						[
							definePlugin({
								manifest: { name: "acme/board" },
								deactivate: async () => {
									journal.push("acme/board deactivated");
								},
							}),
							definePlugin({
								manifest: {
									name: "acme/notes",
									capabilities: [DATABASE_CAPABILITY],
								},
							}),
						],
						logger,
						async () => ({
							stopped: false,
							outcomes: [
								{
									schema: pluginSchemaName("acme/notes"),
									migrated: false,
									applied: [],
									detail:
										"migration 0001_create_notes.sql failed: syntax error",
								},
							],
						}),
					)),
					clients: new Map(),
					files: new Map(),
				}),
				providePluginServiceAccounts: async () => {},
			},
			logger,
		);
		const plugins = reportFailedStart(instance.run(), logger);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: instance.stop,
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: {
					close: async () => {
						journal.push("database closed");
					},
				},
				server: { stop: async () => {} },
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["acme/board deactivated", "database closed"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "plugin_schema_not_migrated",
				plugins: ["acme/notes"],
			}),
		);
		expect(
			entries.filter((entry) => entry.message === "instance failed to start"),
		).toHaveLength(1);
	});
});

describe("unprovided plugin service accounts", () => {
	test("of an instance are logged once, and the shutdown deactivates the started plugins and exits with 1", async () => {
		const { logger, entries } = recordingLogger();
		const journal: string[] = [];
		const instance = createInstanceStart(
			{
				waitForDatabase: async () => "reachable",
				migrateCoreSchema: async () => "migrated",
				startPlugins: async () => ({
					...(await startedPlugins(
						[
							definePlugin({
								manifest: { name: "acme/board" },
								deactivate: async () => {
									journal.push("acme/board deactivated");
								},
							}),
						],
						logger,
					)),
					clients: new Map(),
					files: new Map(),
				}),
				providePluginServiceAccounts: () =>
					Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
			},
			logger,
		);
		const plugins = reportFailedStart(instance.run(), logger);

		const exitCode = await shutDownInstance(
			{
				stopStartingPlugins: instance.stop,
				realtime: STOPPED_REALTIME,
				eventDelivery: { stop: async () => {} },
				jobQueue: { stop: async () => {} },
				database: {
					close: async () => {
						journal.push("database closed");
					},
				},
				server: { stop: async () => {} },
				plugins,
			},
			logger,
		);

		expect(exitCode).toBe(1);
		expect(journal).toEqual(["acme/board deactivated", "database closed"]);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				reason: "plugin_service_accounts_not_provided",
				error: expect.objectContaining({
					message: "connect ECONNREFUSED 127.0.0.1:5432",
				}),
			}),
		);
		expect(
			entries.filter((entry) => entry.message === "instance failed to start"),
		).toHaveLength(1);
	});
});
