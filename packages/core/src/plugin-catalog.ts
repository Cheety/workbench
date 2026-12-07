import { describeThrown, summarize } from "./failure-reason.ts";
import { type HookTimeout, runWithin } from "./hook-timeout.ts";
import type { LoadFailure } from "./load-failures.ts";
import { pluginIdProblem } from "./plugin-id.ts";
import {
	type InvalidPluginReason,
	type ValidPlugin,
	validatePlugin,
} from "./plugin-manifest.ts";
import { quote } from "./quote.ts";
import type { Migration } from "./schema-migrations.ts";

export type PluginPackage = {
	readonly packageName: string;
	readonly pluginId: string;
	readonly version: unknown;
	readonly loadDefinition: () => Promise<unknown>;
	readonly loadMigrations?: () => Promise<readonly Migration[]>;
} & (
	| { readonly clientEntry: string; readonly clientCatalog: string }
	| { readonly clientEntry?: undefined; readonly clientCatalog?: undefined }
);

export type UnreadablePackage = {
	readonly directory: string;
	readonly problem: string;
};

export type PluginDiscovery = {
	readonly packages: readonly PluginPackage[];
	readonly unreadable: readonly UnreadablePackage[];
	/** Plugins a source offers whose artifact the instance refused, by the failure to report if enabled. */
	readonly rejected: readonly LoadFailure[];
};

export type PluginLoad =
	| { readonly loaded: true; readonly plugin: ValidPlugin }
	| { readonly loaded: false; readonly failure: LoadFailure };

export type PluginCatalog = {
	isDiscovered(name: string): boolean;
	load(name: string): Promise<PluginLoad>;
};

export function catalogPlugins(
	{ packages, rejected }: Pick<PluginDiscovery, "packages" | "rejected">,
	offeredCapabilities: readonly string[],
	loadTimeout: HookTimeout,
): PluginCatalog {
	const declaring = Map.groupBy(
		packages,
		(pluginPackage) => pluginPackage.pluginId,
	);
	return {
		isDiscovered: (name) => declaring.has(name),
		load: async (name) => {
			const problem = pluginIdProblem(name);
			if (problem !== undefined)
				return notLoaded(invalidEnabledId(name, problem));
			const [pluginPackage, ...others] = declaring.get(name) ?? [];
			if (pluginPackage === undefined)
				return notLoaded(
					rejected.find((failure) => failure.plugin === name) ??
						unknownPlugin(name),
				);
			if (others.length > 0)
				return notLoaded(duplicatePlugin(name, [pluginPackage, ...others]));
			return loadPlugin(pluginPackage, offeredCapabilities, loadTimeout);
		},
	};
}

async function loadPlugin(
	pluginPackage: PluginPackage,
	offeredCapabilities: readonly string[],
	loadTimeout: HookTimeout,
): Promise<PluginLoad> {
	const { pluginId: declaredId, version } = pluginPackage;
	let definition: unknown;
	try {
		const outcome = await runWithin(
			() =>
				pluginPackage.loadDefinition().then((loaded) => {
					definition = loaded;
				}),
			loadTimeout,
		);
		if (outcome === "timed_out")
			return notLoaded(loadTimedOut(pluginPackage, loadTimeout));
	} catch (error) {
		const thrown = describeThrown(error);
		return notLoaded({
			...invalidPlugin(pluginPackage, {
				reason: "invalid_manifest",
				problems: [`plugin entry failed to load (${summarize(thrown)})`],
			}),
			error: thrown,
		});
	}
	const validation = await validatePlugin(
		{
			declaredId,
			version,
			definition,
			loadMigrations: pluginPackage.loadMigrations,
		},
		offeredCapabilities,
	);
	return validation.valid
		? { loaded: true, plugin: validation.plugin }
		: notLoaded(invalidPlugin(pluginPackage, validation));
}

function notLoaded(failure: LoadFailure): PluginLoad {
	return { loaded: false, failure };
}

const INVALID_PLUGIN_SUBJECTS: Record<InvalidPluginReason, string> = {
	invalid_manifest: "an invalid manifest",
	invalid_plugin_id: "an invalid plugin ID",
};

function invalidPlugin(
	pluginPackage: PluginPackage,
	{
		reason,
		problems,
	}: {
		readonly reason: InvalidPluginReason;
		readonly problems: readonly string[];
	},
): LoadFailure {
	return {
		plugin: pluginPackage.pluginId,
		reason,
		detail: `plugin package ${quote(pluginPackage.packageName)} has ${INVALID_PLUGIN_SUBJECTS[reason]}: ${problems.join("; ")}`,
	};
}

function loadTimedOut(
	pluginPackage: PluginPackage,
	loadTimeout: HookTimeout,
): LoadFailure {
	return {
		plugin: pluginPackage.pluginId,
		reason: "load_timed_out",
		detail: `plugin package ${quote(pluginPackage.packageName)} did not finish loading its plugin entry within ${loadTimeout.ms} ms`,
	};
}

function invalidEnabledId(name: string, problem: string): LoadFailure {
	return {
		plugin: name,
		reason: "invalid_plugin_id",
		detail: `plugin ${quote(name)} is enabled in the instance config, but its ID ${problem}`,
	};
}

function unknownPlugin(name: string): LoadFailure {
	return {
		plugin: name,
		reason: "unknown_plugin",
		detail: `plugin ${quote(name)} is enabled in the instance config, but no plugin package provides it`,
	};
}

function duplicatePlugin(
	name: string,
	packages: readonly PluginPackage[],
): LoadFailure {
	const packageNames = packages.map(({ packageName }) => quote(packageName));
	return {
		plugin: name,
		reason: "duplicate_plugin",
		detail: `plugin ${quote(name)} is declared by several plugin packages: ${packageNames.join(", ")}`,
	};
}
