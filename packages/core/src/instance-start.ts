import type { BunFile } from "bun";
import type { PluginClient } from "./client/client-catalog.ts";
import type { PluginFiles } from "./client-assets.ts";
import {
	type ContributionRegistry,
	NO_CONTRIBUTIONS,
} from "./contribution-registry.ts";
import type { DatabaseWaitOutcome } from "./database-wait.ts";
import { type EventRegistry, registerEvents } from "./event-registry.ts";
import { describeThrown } from "./failure-reason.ts";
import { type JobRegistry, registerJobs } from "./job-registry.ts";
import type { RunningPlugins } from "./kernel.ts";
import type { Logger } from "./logger.ts";
import {
	type OperationRegistry,
	registerOperations,
} from "./operation-registry.ts";
import type { CoreSchemaMigration } from "./schema-migrations.ts";
import type { StartupStatus } from "./server.ts";
import { NO_SERVICES, type ServiceRegistry } from "./service-registry.ts";
import { NO_SETTINGS, type SettingLookup } from "./settings.ts";

export type StartedPlugins = Pick<
	RunningPlugins,
	| "active"
	| "failures"
	| "operations"
	| "settings"
	| "services"
	| "contributions"
	| "events"
	| "jobs"
	| "deactivate"
> & {
	readonly clients: ReadonlyMap<string, PluginClient>;
	readonly files: ReadonlyMap<string, BunFile>;
};

export type PluginClients = Pick<ReadonlyMap<string, PluginClient>, "get">;

export type PluginStartSteps<Plugins extends Pick<StartedPlugins, "active">> = {
	readonly startPlugins: (stopSignal: AbortSignal) => Promise<Plugins>;
	readonly providePluginServiceAccounts: (
		plugins: readonly string[],
	) => Promise<void>;
};

export type PluginStart<Plugins> =
	| { readonly plugins: Plugins; readonly serviceAccounts: "provided" }
	| {
			readonly plugins: Plugins;
			readonly serviceAccounts: "not_provided";
			readonly error: unknown;
	  };

export async function startPluginsWithServiceAccounts<
	Plugins extends Pick<StartedPlugins, "active">,
>(
	steps: PluginStartSteps<Plugins>,
	stopSignal: AbortSignal,
): Promise<PluginStart<Plugins>> {
	const plugins = await steps.startPlugins(stopSignal);
	try {
		await steps.providePluginServiceAccounts(plugins.active);
	} catch (error) {
		return { plugins, serviceAccounts: "not_provided", error };
	}
	return { plugins, serviceAccounts: "provided" };
}

export type InstanceStartSteps = PluginStartSteps<StartedPlugins> & {
	readonly waitForDatabase: (
		stopSignal: AbortSignal,
	) => Promise<DatabaseWaitOutcome>;
	readonly migrateCoreSchema: (
		stopSignal: AbortSignal,
	) => Promise<CoreSchemaMigration>;
};

export type InstanceStart = {
	status(): StartupStatus;
	hasCoreSchema(): boolean;
	activePlugins(): readonly string[];
	readonly operations: OperationRegistry;
	readonly settings: SettingLookup;
	readonly services: ServiceRegistry;
	readonly contributions: ContributionRegistry;
	readonly events: EventRegistry;
	readonly jobs: JobRegistry;
	readonly pluginClients: PluginClients;
	readonly pluginFiles: PluginFiles;
	run(): Promise<StartedPlugins>;
	stop(): void;
};

type StartFailure =
	| "core_schema_not_migrated"
	| "plugin_schema_not_migrated"
	| "plugins_not_started"
	| "plugin_service_accounts_not_provided";

const NO_PLUGINS: StartedPlugins = {
	active: [],
	failures: [],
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

export function createInstanceStart(
	steps: InstanceStartSteps,
	logger: Logger,
): InstanceStart {
	const stopping = new AbortController();
	let status: StartupStatus = "starting";
	let hasCoreSchema = false;
	let operations = NO_PLUGINS.operations;
	let settings = NO_PLUGINS.settings;
	let services = NO_PLUGINS.services;
	let contributions = NO_PLUGINS.contributions;
	let events = NO_PLUGINS.events;
	let jobs = NO_PLUGINS.jobs;
	let clients = NO_PLUGINS.clients;
	let files = NO_PLUGINS.files;
	let activePlugins = NO_PLUGINS.active;
	let running: Promise<StartedPlugins> | undefined;

	const fail = (
		reason: StartFailure,
		details: Record<string, unknown>,
		plugins: StartedPlugins,
	): StartedPlugins => {
		status = "failed";
		logger.error("instance failed to start", { reason, ...details });
		return {
			...plugins,
			deactivate: async () => {
				await plugins.deactivate();
				return "incomplete";
			},
		};
	};

	const start = async (): Promise<StartedPlugins> => {
		const { signal } = stopping;
		if ((await steps.waitForDatabase(signal)) === "stopped") return NO_PLUGINS;
		let coreSchema: CoreSchemaMigration;
		try {
			coreSchema = await steps.migrateCoreSchema(signal);
		} catch (error) {
			return fail(
				"core_schema_not_migrated",
				{ error: describeThrown(error) },
				NO_PLUGINS,
			);
		}
		if (coreSchema === "stopped") return NO_PLUGINS;
		if (coreSchema === "not_migrated")
			return fail("core_schema_not_migrated", {}, NO_PLUGINS);
		hasCoreSchema = true;
		let started: PluginStart<StartedPlugins>;
		try {
			started = await startPluginsWithServiceAccounts(steps, signal);
		} catch (error) {
			return fail(
				"plugins_not_started",
				{ error: describeThrown(error) },
				NO_PLUGINS,
			);
		}
		const { plugins } = started;
		if (started.serviceAccounts === "not_provided")
			return fail(
				"plugin_service_accounts_not_provided",
				{ error: describeThrown(started.error) },
				plugins,
			);
		operations = plugins.operations;
		settings = plugins.settings;
		services = plugins.services;
		contributions = plugins.contributions;
		events = plugins.events;
		jobs = plugins.jobs;
		clients = plugins.clients;
		files = plugins.files;
		activePlugins = plugins.active;
		const unmigrated = plugins.failures
			.filter((failure) => failure.reason === "migration_failed")
			.map((failure) => failure.plugin);
		if (unmigrated.length > 0)
			return fail(
				"plugin_schema_not_migrated",
				{ plugins: unmigrated },
				plugins,
			);
		if (!signal.aborted) {
			status = "started";
			logger.info("instance started", {});
		}
		return plugins;
	};

	return {
		status: () => status,
		hasCoreSchema: () => hasCoreSchema,
		activePlugins: () => activePlugins,
		operations: {
			find: (name) => operations.find(name),
			list: () => operations.list(),
			grantableRights: () => operations.grantableRights(),
			startRolesGranting: (right) => operations.startRolesGranting(right),
			operationNames: () => operations.operationNames(),
		},
		settings: { get: (name) => settings.get(name) },
		services: {
			implementationsOf: (contract) => services.implementationsOf(contract),
		},
		contributions: {
			contributionsTo: (plugin, extensionPoint) =>
				contributions.contributionsTo(plugin, extensionPoint),
		},
		events: {
			findEvent: (name) => events.findEvent(name),
			subscriptions: () => events.subscriptions(),
			subscribersOf: (event) => events.subscribersOf(event),
			findSubscription: (subscriber, event) =>
				events.findSubscription(subscriber, event),
		},
		jobs: {
			find: (name) => jobs.find(name),
			names: () => jobs.names(),
			cronJobs: () => jobs.cronJobs(),
			pluginOf: (name) => jobs.pluginOf(name),
		},
		pluginClients: { get: (name) => clients.get(name) },
		pluginFiles: { get: (path) => files.get(path) },
		run: () => {
			running ??= start().catch((error: unknown) => {
				status = "failed";
				throw error;
			});
			return running;
		},
		stop: () => stopping.abort(),
	};
}
