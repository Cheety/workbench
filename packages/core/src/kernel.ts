import {
	type Capabilities,
	DATABASE_CAPABILITY,
	type DatabaseCapability,
	type EventSubscriptionCapability,
	executedBinaryOf,
	type PluginContext,
	SECRETS_CAPABILITY,
	subscribedEventOf,
	UndeclaredCapabilityError,
} from "@workbench/sdk";
import {
	acceptContributions,
	type ContributionRegistry,
} from "./contribution-registry.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { coreJobs } from "./core-jobs.ts";
import { coreOperations } from "./core-operations.ts";
import { coreSettings } from "./core-settings.ts";
import {
	discoveredPluginsOf,
	type PluginDiscovery,
} from "./discovered-plugins.ts";
import { type EventRegistry, registerEvents } from "./event-registry.ts";
import {
	describeThrown,
	summarize,
	type ThrownError,
} from "./failure-reason.ts";
import { type HookTimeout, runWithin } from "./hook-timeout.ts";
import { type JobRegistry, registerJobs } from "./job-registry.ts";
import { type LoadFailure, LoadFailures } from "./load-failures.ts";
import type { Logger } from "./logger.ts";
import {
	type OperationRegistry,
	registerOperations,
} from "./operation-registry.ts";
import { declaredOverridesOf } from "./overrides.ts";
import { attemptedPluginsOf } from "./plugin-administration.ts";
import { pluginSchemaName } from "./plugin-id.ts";
import { BUILT_IN_CAPABILITIES, type ValidPlugin } from "./plugin-manifest.ts";
import { activeRegistrationsOf } from "./plugin-registrations.ts";
import { dependencyNotLoaded, resolvePlugins } from "./plugin-resolution.ts";
import { quote } from "./quote.ts";
import type {
	MigrationRun,
	SchemaMigrationOutcome,
	SchemaMigrations,
} from "./schema-migrations.ts";
import type { SchemaName } from "./schema-name.ts";
import type { SecretsKey } from "./secrets-key.ts";
import { registerServices, type ServiceRegistry } from "./service-registry.ts";
import { type DeclaredSettings, declaredSettingsOf } from "./settings.ts";
import type { SourcesClient } from "./sources-client.ts";
import { describeSystemFailure } from "./system-error.ts";

export type {
	PluginDiscovery,
	PluginPackage,
	UnreadablePackage,
} from "./discovered-plugins.ts";
export type { HookTimeout } from "./hook-timeout.ts";
export type { LoadFailure } from "./load-failures.ts";

export type CapabilityProviders = Readonly<Record<string, () => unknown>>;

export type MigrateSchemas = (
	schemas: readonly SchemaMigrations[],
) => Promise<MigrationRun>;

export type KernelOptions = {
	readonly discover: () => Promise<PluginDiscovery>;
	readonly enabledPlugins: readonly string[];
	readonly capabilityProviders: CapabilityProviders;
	readonly migrateSchemas: MigrateSchemas;
	readonly hookTimeout: HookTimeout;
	readonly sources: SourcesClient;
	readonly secretsKey: SecretsKey;
	readonly workbenchVersion: string;
	readonly stopSignal?: AbortSignal;
	readonly logger: Logger;
};

export type DeactivationOutcome = "clean" | "incomplete";

export type RunningPlugins = {
	readonly active: readonly string[];
	readonly failures: readonly LoadFailure[];
	readonly operations: OperationRegistry;
	readonly settings: DeclaredSettings;
	readonly events: EventRegistry;
	readonly jobs: JobRegistry;
	readonly services: ServiceRegistry;
	readonly contributions: ContributionRegistry;
	deactivate(): Promise<DeactivationOutcome>;
};

export async function startPlugins(
	options: KernelOptions,
): Promise<RunningPlugins> {
	const { logger } = options;
	const failures = new LoadFailures(logger);
	const declaredByCore = await coreSettings();

	const discovered = await discoverPackages(options);
	const { active, notActive } = await activateEnabledPlugins(
		discovered,
		options,
		failures,
	);
	const events = registerEvents({
		active: [CORE_EVENTS, ...active],
		notActive,
	});
	warnOfUndeclaredEvents(active, events, logger);
	const { registry: contributions, accepted: acceptedContributions } =
		await acceptContributions(active, {
			hookTimeout: options.hookTimeout,
			logger,
		});
	const activeNames = active.map((plugin) => plugin.name);
	logger.info("plugins started", {
		active: activeNames,
		notLoaded: failures.all.map((failure) => failure.plugin),
	});

	const settings = declaredSettingsOf([
		...declaredByCore,
		...active.flatMap((plugin) => plugin.settings),
	]);
	let deactivation: Promise<DeactivationOutcome> | undefined;
	return {
		active: activeNames,
		failures: failures.all,
		operations: registerOperations([
			...coreOperations({
				settings,
				linkTypes: new Set(active.flatMap((plugin) => plugin.linkTypes)),
				overrides: declaredOverridesOf(
					active.flatMap((plugin) => plugin.overrides),
				),
				registrations: activeRegistrationsOf(active, acceptedContributions),
				attempted: attemptedPluginsOf(active, failures.all),
				workbenchVersion: options.workbenchVersion,
			}),
			...active.flatMap((plugin) => plugin.operations),
		]),
		settings,
		events,
		jobs: registerJobs(
			[
				...active.flatMap((plugin) => plugin.jobs),
				...coreJobs(
					events,
					{ sources: options.sources, secretsKey: options.secretsKey },
					options.hookTimeout,
					logger,
				),
			],
			active.map(({ name, version, jobClass }) => ({
				name,
				version,
				jobClass,
			})),
		),
		services: registerServices(active.flatMap((plugin) => plugin.services)),
		contributions,
		deactivate: () => {
			deactivation ??= deactivate(active, options);
			return deactivation;
		},
	};
}

function warnOfUndeclaredEvents(
	active: readonly ValidPlugin[],
	events: EventRegistry,
	logger: Logger,
): void {
	for (const { subscriptions } of active)
		for (const { subscriber, event } of subscriptions)
			if (events.findEvent(event) === undefined)
				logger.warn("subscribed event not declared", { subscriber, event });
}

type EnabledPlugins = {
	readonly active: readonly ValidPlugin[];
	readonly notActive: readonly ValidPlugin[];
};

async function activateEnabledPlugins(
	discovered: DiscoveredPackages,
	options: KernelOptions,
	failures: LoadFailures,
): Promise<EnabledPlugins> {
	const { logger, stopSignal } = options;
	const active: ValidPlugin[] = [];
	if (stopSignal?.aborted) {
		logger.info("plugin start stopped", {
			notActivated: options.enabledPlugins,
		});
		return { active, notActive: [] };
	}
	const { valid, activationOrder, matchingOptionalDependencies, warnings } =
		await resolvePlugins(
			discoveredPluginsOf(
				discovered,
				[...BUILT_IN_CAPABILITIES, ...Object.keys(options.capabilityProviders)],
				options.hookTimeout,
			),
			{
				enabledPlugins: options.enabledPlugins,
				workbenchVersion: options.workbenchVersion,
				failures,
			},
		);
	for (const warning of warnings)
		logger.warn("optional dependency ignored", warning);
	logger.info("plugins resolved", {
		activationOrder: activationOrder.map((plugin) => plugin.name),
	});
	const migrated = stopSignal?.aborted
		? activationOrder
		: await migratePluginSchemas(activationOrder, options, failures);
	const activeNames = new Set<string>();
	for (const [position, plugin] of migrated.entries()) {
		if (stopSignal?.aborted) {
			logger.info("plugin start stopped", {
				notActivated: migrated
					.slice(position)
					.map((remaining) => remaining.name),
			});
			break;
		}
		const failure = await activate(plugin, options, {
			failures,
			activeOptionalDependencies: new Set(
				(matchingOptionalDependencies.get(plugin.name) ?? []).filter(
					(dependency) => activeNames.has(dependency),
				),
			),
		});
		if (failure !== undefined) {
			failures.reject(failure);
			continue;
		}
		active.push(plugin);
		activeNames.add(plugin.name);
		logger.info("plugin activated", {
			plugin: plugin.name,
			version: plugin.version,
		});
	}
	return {
		active,
		notActive: valid.filter((plugin) => !active.includes(plugin)),
	};
}

async function migratePluginSchemas(
	plugins: readonly ValidPlugin[],
	{ migrateSchemas }: KernelOptions,
	failures: LoadFailures,
): Promise<readonly ValidPlugin[]> {
	const owners = new Map<SchemaName, ValidPlugin>();
	const schemas: SchemaMigrations[] = [];
	for (const plugin of plugins) {
		if (!plugin.capabilities.includes(DATABASE_CAPABILITY)) continue;
		try {
			const schema = pluginSchemaName(plugin.name);
			schemas.push({ schema, migrations: await plugin.loadMigrations() });
			owners.set(schema, plugin);
		} catch (error) {
			const thrown = describeThrown(error);
			failures.reject(migrationFailed(plugin, summarize(thrown), thrown));
		}
	}
	if (schemas.length > 0) {
		try {
			const run = await migrateSchemas(schemas);
			if (!run.stopped) rejectUnmigrated(owners, run.outcomes, failures);
		} catch (error) {
			const thrown = describeThrown(error);
			for (const owner of owners.values())
				failures.reject(migrationFailed(owner, summarize(thrown), thrown));
		}
	}
	return plugins.filter((plugin) => failures.find(plugin.name) === undefined);
}

function rejectUnmigrated(
	owners: ReadonlyMap<SchemaName, ValidPlugin>,
	outcomes: readonly SchemaMigrationOutcome[],
	failures: LoadFailures,
): void {
	const failed = new Map(
		outcomes.flatMap((outcome) =>
			outcome.migrated ? [] : [[outcome.schema, outcome] as const],
		),
	);
	for (const [schema, owner] of owners) {
		const failure = failed.get(schema);
		if (failure !== undefined)
			failures.reject(migrationFailed(owner, failure.detail, failure.error));
	}
}

function migrationFailed(
	plugin: ValidPlugin,
	cause: string,
	error: ThrownError | undefined,
): LoadFailure {
	const failure: LoadFailure = {
		plugin: plugin.name,
		reason: "migration_failed",
		detail: `plugin ${quote(plugin.name)} was not activated because its schema could not be migrated: ${cause}`,
	};
	return error === undefined ? failure : { ...failure, error };
}

type DiscoveredPackages = Pick<PluginDiscovery, "packages" | "rejected">;

async function discoverPackages(
	options: KernelOptions,
): Promise<DiscoveredPackages> {
	try {
		const { packages, unreadable, rejected } = await options.discover();
		for (const unreadablePackage of unreadable)
			options.logger.error("plugin package ignored", unreadablePackage);
		options.logger.info("plugins discovered", {
			packages: packages.map((pluginPackage) => pluginPackage.packageName),
		});
		return { packages, rejected };
	} catch (error) {
		options.logger.error(
			"plugin discovery failed",
			describeSystemFailure(error),
		);
		return { packages: [], rejected: [] };
	}
}

type ActivationState = {
	readonly failures: LoadFailures;
	readonly activeOptionalDependencies: ReadonlySet<string>;
};

async function activate(
	plugin: ValidPlugin,
	{ capabilityProviders, hookTimeout }: KernelOptions,
	{ failures, activeOptionalDependencies }: ActivationState,
): Promise<LoadFailure | undefined> {
	for (const required of plugin.requires.keys()) {
		const cause = failures.find(required);
		if (cause !== undefined)
			return dependencyNotLoaded(plugin, required, cause);
	}
	const provision = provideContext(
		plugin,
		capabilityProviders,
		activeOptionalDependencies,
	);
	if (!provision.provided) return provision.failure;
	try {
		const outcome = await runWithin(
			() => plugin.activate(provision.context),
			hookTimeout,
		);
		if (outcome === "finished") return undefined;
		return {
			plugin: plugin.name,
			reason: "activation_timed_out",
			detail: `plugin ${quote(plugin.name)} did not finish activating within ${hookTimeout.ms} ms`,
		};
	} catch (error) {
		const thrown = describeThrown(error);
		return {
			plugin: plugin.name,
			reason: "activation_failed",
			detail: `plugin ${quote(plugin.name)} failed to activate (${summarize(thrown)})`,
			error: thrown,
		};
	}
}

type ContextProvision =
	| { readonly provided: true; readonly context: PluginContext }
	| { readonly provided: false; readonly failure: LoadFailure };

function provideContext(
	plugin: ValidPlugin,
	providers: CapabilityProviders,
	activeOptionalDependencies: ReadonlySet<string>,
): ContextProvision {
	const granted = new Map<string, unknown>();
	for (const capability of plugin.capabilities) {
		try {
			granted.set(capability, provide(capability, plugin.name, providers));
		} catch (error) {
			const thrown = describeThrown(error);
			return {
				provided: false,
				failure: {
					plugin: plugin.name,
					reason: "capability_unavailable",
					detail: `plugin ${quote(plugin.name)} was not activated because the instance could not provide the capability ${quote(capability)} (${summarize(thrown)})`,
					error: thrown,
				},
			};
		}
	}
	// The overloads state what `provide` builds under each name; the compiler
	// takes that pairing on trust here, the kernel tests hold it.
	function capability<Name extends keyof Capabilities>(
		name: Name,
	): Capabilities[Name];
	function capability(name: string): unknown;
	function capability(name: string): unknown {
		if (!granted.has(name))
			throw new UndeclaredCapabilityError(plugin.name, name);
		return granted.get(name);
	}
	return {
		provided: true,
		context: { capability, activeOptionalDependencies },
	};
}

function provide(
	capability: string,
	plugin: string,
	providers: CapabilityProviders,
): unknown {
	if (capability === DATABASE_CAPABILITY) {
		const database: DatabaseCapability = { schema: pluginSchemaName(plugin) };
		return database;
	}
	if (capability === SECRETS_CAPABILITY) return undefined;
	if (executedBinaryOf(capability) !== undefined) return undefined;
	const event = subscribedEventOf(capability);
	if (event !== undefined) {
		const subscription: EventSubscriptionCapability = { event };
		return subscription;
	}
	return providers[capability]?.();
}

async function deactivate(
	active: readonly ValidPlugin[],
	{ hookTimeout, logger }: KernelOptions,
): Promise<DeactivationOutcome> {
	let outcome: DeactivationOutcome = "clean";
	for (const plugin of active.toReversed()) {
		try {
			const hook = await runWithin(() => plugin.deactivate(), hookTimeout);
			if (hook === "finished") {
				logger.info("plugin deactivated", { plugin: plugin.name });
				continue;
			}
			logger.error("plugin deactivation timed out", {
				plugin: plugin.name,
				timeoutMs: hookTimeout.ms,
			});
		} catch (error) {
			logger.error("plugin failed to deactivate", {
				plugin: plugin.name,
				error: describeThrown(error),
			});
		}
		outcome = "incomplete";
	}
	return outcome;
}
