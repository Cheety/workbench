import { describe, expect, test } from "bun:test";
import { NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { NO_CONTRIBUTIONS } from "./contribution-registry.ts";
import type { DatabaseWaitOutcome } from "./database-wait.ts";
import {
	type RegisteredEvent,
	type RegisteredSubscription,
	registerEvents,
} from "./event-registry.ts";
import {
	createInstanceStart,
	type InstanceStart,
	type InstanceStartSteps,
	type StartedPlugins,
} from "./instance-start.ts";
import { type RegisteredJob, registerJobs } from "./job-registry.ts";
import type { LoadFailure } from "./kernel.ts";
import {
	type RegisteredOperation,
	registerOperations,
} from "./operation-registry.ts";
import { pluginOwner } from "./owner.ts";
import type { CoreSchemaMigration } from "./schema-migrations.ts";
import { NO_SERVICES } from "./service-registry.ts";
import { NO_SETTINGS } from "./settings.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";

function pluginsWith(...failures: LoadFailure[]): StartedPlugins {
	return {
		active: [],
		failures,
		operations: registerOperations([]),
		settings: NO_SETTINGS,
		services: NO_SERVICES,
		contributions: NO_CONTRIBUTIONS,
		events: registerEvents({ active: [], notActive: [] }),
		jobs: registerJobs([], []),
		clients: new Map(),
		files: new Map(),
		deactivate: async () => "clean",
	};
}

const MIGRATION_FAILED: LoadFailure = {
	plugin: "acme/notes",
	reason: "migration_failed",
	detail:
		'plugin "acme/notes" was not activated because its schema could not be migrated: boom',
};

const failingServiceAccounts: InstanceStartSteps["providePluginServiceAccounts"] =
	async (plugins) => {
		if (plugins.length === 0) return;
		throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
	};

function steps(
	overrides: Partial<InstanceStartSteps> = {},
): InstanceStartSteps {
	return {
		waitForDatabase: async (): Promise<DatabaseWaitOutcome> => "reachable",
		migrateCoreSchema: async (): Promise<CoreSchemaMigration> => "migrated",
		startPlugins: async () => pluginsWith(),
		providePluginServiceAccounts: async () => {},
		...overrides,
	};
}

function pendingStep<Outcome>() {
	const called = Promise.withResolvers<void>();
	const outcome = Promise.withResolvers<Outcome>();
	return {
		called: called.promise,
		run: (): Promise<Outcome> => {
			called.resolve();
			return outcome.promise;
		},
		finish: (value: Outcome) => outcome.resolve(value),
	};
}

type StoppedStep = (stopSignal: AbortSignal) => Promise<"stopped">;

function stepStoppedBySignal(): {
	readonly called: Promise<void>;
	readonly run: StoppedStep;
} {
	const called = Promise.withResolvers<void>();
	return {
		called: called.promise,
		run: (stopSignal) => {
			called.resolve();
			return new Promise((resolve) => {
				stopSignal.addEventListener("abort", () => resolve("stopped"), {
					once: true,
				});
			});
		},
	};
}

describe("instance start", () => {
	test("names no active plugin before the plugins started and the active ones after", async () => {
		const { logger } = recordingLogger();
		const instance = createInstanceStart(
			steps({
				startPlugins: async () => ({
					...pluginsWith(),
					active: ["workbench/default-layout", "acme/notes"],
				}),
			}),
			logger,
		);
		const before = instance.activePlugins();

		await instance.run();

		expect({ before, after: instance.activePlugins() }).toEqual({
			before: [],
			after: ["workbench/default-layout", "acme/notes"],
		});
	});

	test("runs each step only once the previous one is done, is starting meanwhile and started after the last", async () => {
		const called: string[] = [];
		const observed: { called: string[]; status: string }[] = [];
		const databaseWait = pendingStep<DatabaseWaitOutcome>();
		const coreMigration = pendingStep<CoreSchemaMigration>();
		const pluginStart = pendingStep<StartedPlugins>();
		const { logger, entries } = recordingLogger();
		const instance = createInstanceStart(
			{
				waitForDatabase: () => {
					called.push("wait for database");
					return databaseWait.run();
				},
				migrateCoreSchema: () => {
					called.push("migrate core");
					return coreMigration.run();
				},
				startPlugins: () => {
					called.push("start plugins");
					return pluginStart.run();
				},
				providePluginServiceAccounts: async () => {},
			},
			logger,
		);
		const observe = () =>
			observed.push({ called: [...called], status: instance.status() });

		const running = instance.run();
		await databaseWait.called;
		observe();
		databaseWait.finish("reachable");
		await coreMigration.called;
		observe();
		coreMigration.finish("migrated");
		await pluginStart.called;
		observe();
		pluginStart.finish(pluginsWith());
		await running;

		expect(observed).toEqual([
			{ called: ["wait for database"], status: "starting" },
			{ called: ["wait for database", "migrate core"], status: "starting" },
			{
				called: ["wait for database", "migrate core", "start plugins"],
				status: "starting",
			},
		]);
		expect(instance.status()).toBe("started");
		expect(entries).toContainEqual(
			expect.objectContaining({ level: "info", message: "instance started" }),
		);
	});

	test.each<[string, Partial<InstanceStartSteps>, LogEntry]>([
		[
			"a core migration fails",
			{ migrateCoreSchema: async () => "not_migrated" },
			{ reason: "core_schema_not_migrated" },
		],
		[
			"the core migration cannot run",
			{
				migrateCoreSchema: () =>
					Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
			},
			{
				reason: "core_schema_not_migrated",
				error: expect.objectContaining({
					message: "connect ECONNREFUSED 127.0.0.1:5432",
				}),
			},
		],
		[
			"the schema of a plugin is not migrated",
			{ startPlugins: async () => pluginsWith(MIGRATION_FAILED) },
			{ reason: "plugin_schema_not_migrated", plugins: ["acme/notes"] },
		],
		[
			"the plugin service accounts cannot be provided",
			{
				startPlugins: async () => ({
					...pluginsWith(),
					active: ["acme/notes"],
				}),
				providePluginServiceAccounts: failingServiceAccounts,
			},
			{
				reason: "plugin_service_accounts_not_provided",
				error: expect.objectContaining({
					message: "connect ECONNREFUSED 127.0.0.1:5432",
				}),
			},
		],
	])("has failed and says why when %s", async (_, failing, logged) => {
		const { logger, entries } = recordingLogger();
		const instance = createInstanceStart(steps(failing), logger);

		await instance.run();

		expect(instance.status()).toBe("failed");
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "instance failed to start",
				...logged,
			}),
		);
	});

	test("has failed, says why once and reports an incomplete deactivation when the plugins cannot be started", async () => {
		const { logger, entries } = recordingLogger();
		const instance = createInstanceStart(
			steps({
				startPlugins: () =>
					Promise.reject(new Error("ENOSPC: no space left on device")),
			}),
			logger,
		);

		const plugins = await instance.run();

		expect({
			status: instance.status(),
			entries,
			deactivation: await plugins.deactivate(),
		}).toEqual({
			status: "failed",
			entries: [
				expect.objectContaining({
					level: "error",
					message: "instance failed to start",
					reason: "plugins_not_started",
					error: expect.objectContaining({
						message: "ENOSPC: no space left on device",
					}),
				}),
			],
			deactivation: "incomplete",
		});
	});

	test.each<[string, Partial<InstanceStartSteps>]>([
		[
			"a core migration fails",
			{ migrateCoreSchema: async () => "not_migrated" },
		],
		[
			"the core migration cannot run",
			{
				migrateCoreSchema: () =>
					Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")),
			},
		],
	])("reports an incomplete deactivation when %s", async (_, failing) => {
		const instance = createInstanceStart(
			steps(failing),
			recordingLogger().logger,
		);

		const plugins = await instance.run();

		expect(await plugins.deactivate()).toBe("incomplete");
	});

	test.each<[string, (plugins: StartedPlugins) => Partial<InstanceStartSteps>]>(
		[
			[
				"the schema of a plugin is not migrated",
				(plugins) => ({
					startPlugins: async () => ({
						...plugins,
						failures: [MIGRATION_FAILED],
					}),
				}),
			],
			[
				"the plugin service accounts cannot be provided",
				(plugins) => ({
					startPlugins: async () => plugins,
					providePluginServiceAccounts: failingServiceAccounts,
				}),
			],
		],
	)(
		"deactivates the started plugins and reports an incomplete deactivation when %s",
		async (_, failing) => {
			let deactivations = 0;
			let deactivation: Promise<"clean"> | undefined;
			const started: StartedPlugins = {
				...pluginsWith(),
				active: ["acme/board"],
				deactivate: () => {
					deactivation ??= Promise.resolve().then((): "clean" => {
						deactivations += 1;
						return "clean";
					});
					return deactivation;
				},
			};
			const instance = createInstanceStart(
				steps(failing(started)),
				recordingLogger().logger,
			);

			const plugins = await instance.run();

			expect({
				deactivation: await plugins.deactivate(),
				deactivations,
			}).toEqual({
				deactivation: "incomplete",
				deactivations: 1,
			});
		},
	);

	test("provides the plugin service accounts of the active plugins before it switches to their registries and reports started", async () => {
		const provision = pendingStep<void>();
		const provided: (readonly string[])[] = [];
		const instance = createInstanceStart(
			steps({
				startPlugins: async () => ({
					...pluginsWith(),
					active: ["acme/notes", "board"],
					jobs: registerJobs([archiveLabels], []),
				}),
				providePluginServiceAccounts: (plugins) => {
					provided.push(plugins);
					return provision.run();
				},
			}),
			recordingLogger().logger,
		);

		const running = instance.run();
		await provision.called;
		const whileProviding = {
			status: instance.status(),
			jobs: instance.jobs.names(),
		};
		provision.finish();
		await running;

		expect({ provided, whileProviding, status: instance.status() }).toEqual({
			provided: [["acme/notes", "board"]],
			whileProviding: { status: "starting", jobs: [] },
			status: "started",
		});
	});

	test("serves the clients and files of the plugins it started, and none before", async () => {
		const pluginStart = pendingStep<StartedPlugins>();
		const client = {
			catalog: {
				messages: { en: {}, de: {} },
				views: [],
				commands: [],
				contributions: [],
				settings: [],
				layout: false,
			},
			chunk: "/plugins/0123456789abcdef/index.js",
			stylesheet: "/plugins/0123456789abcdef/styles.css",
		};
		const file = Bun.file("/plugins/0123456789abcdef/index.js");
		const instance = createInstanceStart(
			steps({ startPlugins: pluginStart.run }),
			recordingLogger().logger,
		);

		const running = instance.run();
		await pluginStart.called;
		const whileStarting = {
			client: instance.pluginClients.get("acme/notes"),
			file: instance.pluginFiles.get(client.chunk),
		};
		pluginStart.finish({
			...pluginsWith(),
			active: ["acme/notes"],
			clients: new Map([["acme/notes", client]]),
			files: new Map([[client.chunk, file]]),
		});
		await running;

		expect(whileStarting).toEqual({ client: undefined, file: undefined });
		expect(instance.pluginClients.get("acme/notes")).toEqual(client);
		expect(instance.pluginFiles.get(client.chunk)).toBe(file);
	});

	test("starts no plugin when the core schema is not migrated", async () => {
		let started = false;
		const instance = createInstanceStart(
			steps({
				migrateCoreSchema: async () => "not_migrated",
				startPlugins: async () => {
					started = true;
					return pluginsWith();
				},
			}),
			recordingLogger().logger,
		);

		await instance.run();

		expect(started).toBe(false);
	});

	test("has no core schema while it is being migrated", async () => {
		const coreMigration = pendingStep<CoreSchemaMigration>();
		const instance = createInstanceStart(
			steps({ migrateCoreSchema: coreMigration.run }),
			recordingLogger().logger,
		);

		void instance.run();
		await coreMigration.called;

		expect(instance.hasCoreSchema()).toBe(false);
	});

	test("has no core schema when it is not migrated", async () => {
		const instance = createInstanceStart(
			steps({ migrateCoreSchema: async () => "not_migrated" }),
			recordingLogger().logger,
		);

		await instance.run();

		expect(instance.hasCoreSchema()).toBe(false);
	});

	test("has the core schema once it is migrated, while the plugins are still starting", async () => {
		const pluginsStarting = Promise.withResolvers<void>();
		const instance = createInstanceStart(
			steps({
				startPlugins: () => {
					pluginsStarting.resolve();
					return new Promise(() => {});
				},
			}),
			recordingLogger().logger,
		);

		void instance.run();
		await pluginsStarting.promise;

		expect(instance.hasCoreSchema()).toBe(true);
	});

	test("has failed when a step throws unexpectedly, and passes the error on", async () => {
		const instance = createInstanceStart(
			steps({
				waitForDatabase: () => Promise.reject(new Error("disk on fire")),
			}),
			recordingLogger().logger,
		);

		const run = instance.run();

		await expect(run).rejects.toThrow("disk on fire");
		expect(instance.status()).toBe("failed");
	});

	test("hands each step the signal that stop raises, and stays starting once stopped", async () => {
		const signals: AbortSignal[] = [];
		const { logger, entries } = recordingLogger();
		const instance = createInstanceStart(
			{
				waitForDatabase: async (stopSignal) => {
					signals.push(stopSignal);
					return "reachable";
				},
				migrateCoreSchema: async (stopSignal) => {
					signals.push(stopSignal);
					return "migrated";
				},
				startPlugins: async (stopSignal) => {
					signals.push(stopSignal);
					instance.stop();
					return pluginsWith();
				},
				providePluginServiceAccounts: async () => {},
			},
			logger,
		);

		await instance.run();

		expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
		expect(instance.status()).toBe("starting");
		expect(entries.map((entry) => entry.message)).not.toContain(
			"instance started",
		);
	});

	test.each<[string, (run: StoppedStep) => Partial<InstanceStartSteps>]>([
		["waiting for the database", (run) => ({ waitForDatabase: run })],
		["migrating the core schema", (run) => ({ migrateCoreSchema: run })],
	])("starts no plugin when it is stopped while %s", async (_, stopping) => {
		let started = false;
		const stoppedStep = stepStoppedBySignal();
		const instance = createInstanceStart(
			steps({
				...stopping(stoppedStep.run),
				startPlugins: async () => {
					started = true;
					return pluginsWith();
				},
			}),
			recordingLogger().logger,
		);
		const running = instance.run();
		await stoppedStep.called;

		instance.stop();

		const plugins = await running;

		expect(started).toBe(false);
		expect(await plugins.deactivate()).toBe("clean");
		expect(instance.status()).toBe("starting");
	});
});

const renameLabel: RegisteredOperation = {
	name: "acme/board.renameLabel",
	owner: pluginOwner("acme/board"),
	kind: "mutation",
	scope: "workspace",
	target: "workspace",
	capabilities: [],
	right: "acme/board.label.edit",
	takesIdempotencyKey: true,
	grant: { by: "role", grantedTo: new Set(["owner"]) },
	validateInput: async (value) => ({ valid: true, value }),
	validateOutput: async (value) => ({ valid: true, value }),
	describeInput: () => ({}),
	describeOutput: () => ({}),
	declaredErrors: null,
	auditSubjectOf: () => NO_AUDIT_SUBJECT,
	execute: async () => ({}),
};

const labelRenamed: RegisteredEvent = {
	name: "board.LabelRenamed",
	version: 1,
	validatePayload: async (value) => ({ valid: true, value }),
};

const indexLabel: RegisteredSubscription = {
	subscriber: "search",
	event: labelRenamed.name,
	validatePayload: labelRenamed.validatePayload,
	handle: async () => {},
};

const archiveLabels: RegisteredJob = {
	kind: "enqueued",
	owner: pluginOwner("acme/board"),
	name: "acme/board.archiveLabels",
	maxAttempts: 3,
	validatePayload: async (value) => ({ valid: true, value }),
	run: async () => {},
};

type RegistryCase = {
	readonly kind: string;
	readonly registered: Partial<StartedPlugins>;
	readonly seen: (instance: InstanceStart) => Record<string, unknown>;
	readonly whileStarting: Record<string, unknown>;
	readonly onceStarted: Record<string, unknown>;
};

const registries: RegistryCase[] = [
	{
		kind: "operations",
		registered: { operations: registerOperations([renameLabel]) },
		seen: (instance) => ({
			operation: instance.operations.find("acme/board.renameLabel")?.name,
			listed: instance.operations.list().map((operation) => operation.name),
		}),
		whileStarting: { operation: undefined, listed: [] },
		onceStarted: {
			operation: "acme/board.renameLabel",
			listed: ["acme/board.renameLabel"],
		},
	},
	{
		kind: "events and their subscriptions",
		registered: {
			events: registerEvents({
				active: [{ events: [labelRenamed], subscriptions: [indexLabel] }],
				notActive: [],
			}),
		},
		seen: (instance) => ({
			event: instance.events.findEvent("board.LabelRenamed")?.name,
			subscribers: instance.events.subscribersOf("board.LabelRenamed"),
		}),
		whileStarting: { event: undefined, subscribers: [] },
		onceStarted: { event: "board.LabelRenamed", subscribers: ["search"] },
	},
	{
		kind: "jobs",
		registered: { jobs: registerJobs([archiveLabels], []) },
		seen: (instance) => ({
			job: instance.jobs.find("acme/board.archiveLabels")?.name,
			names: instance.jobs.names(),
		}),
		whileStarting: { job: undefined, names: [] },
		onceStarted: {
			job: "acme/board.archiveLabels",
			names: ["acme/board.archiveLabels"],
		},
	},
];

describe("the registries of an instance", () => {
	test.each(registries)(
		"have none of the $kind of the plugins while they are still starting and switch to them once they started",
		async ({ registered, seen, whileStarting, onceStarted }) => {
			const pluginStart = pendingStep<StartedPlugins>();
			const instance = createInstanceStart(
				steps({ startPlugins: pluginStart.run }),
				recordingLogger().logger,
			);
			const running = instance.run();
			await pluginStart.called;
			const seenWhileStarting = seen(instance);

			pluginStart.finish({ ...pluginsWith(), ...registered });
			await running;

			expect({
				whileStarting: seenWhileStarting,
				onceStarted: seen(instance),
			}).toEqual({
				whileStarting,
				onceStarted,
			});
		},
	);
});
