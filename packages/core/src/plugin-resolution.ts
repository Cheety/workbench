import type { DiscoveredPlugins, PluginLoad } from "./discovered-plugins.ts";
import type { LoadFailure, LoadFailures } from "./load-failures.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";
import { unmetWorkbenchRange } from "./workbench-version.ts";

export type LoadWarning = {
	readonly plugin: string;
	readonly reason: "optional_dependency_mismatch";
	readonly detail: string;
};

export type PluginResolution = {
	readonly valid: readonly ValidPlugin[];
	readonly activationOrder: readonly ValidPlugin[];
	readonly matchingOptionalDependencies: ReadonlyMap<string, readonly string[]>;
	readonly warnings: readonly LoadWarning[];
};

export type ResolutionInput = {
	readonly enabledPlugins: readonly string[];
	readonly workbenchVersion: string;
	readonly failures: LoadFailures;
};

type DependencyOutcome =
	| { readonly resolved: true; readonly matchingOptional: readonly string[] }
	| { readonly resolved: false; readonly failure: LoadFailure };

/**
 * Orders the plugins marked active so that every required plugin and every
 * matching optional dependency comes before the plugin that names it. Rejects
 * into `failures` a plugin whose `workbench` range the instance version does
 * not satisfy, whose required plugins are not resolved in a matching version,
 * or that is part of a cycle through required or optional dependencies. An
 * optional dependency in a version outside its range counts as missing and
 * yields a warning.
 */
export async function resolvePlugins(
	discovered: DiscoveredPlugins,
	{ enabledPlugins, workbenchVersion, failures }: ResolutionInput,
): Promise<PluginResolution> {
	const loads = new Map<string, PluginLoad>();
	for (const name of new Set(enabledPlugins))
		loads.set(name, await discovered.load(name));
	const compatibleLoads = compatible(loads, workbenchVersion);
	const loadableLoads = loadable(compatibleLoads);
	const cycles = findDependencyCycles(compatibleLoads, loadableLoads);
	const activationOrder: ValidPlugin[] = [];
	const matchingOptionalDependencies = new Map<string, readonly string[]>();
	const warnings: LoadWarning[] = [];
	const resolved = new Map<string, ValidPlugin>();
	const resolving: string[] = [];

	const rejected = (failure: LoadFailure): PluginLoad => {
		failures.reject(failure);
		return { loaded: false, failure };
	};

	const resolve = async (name: string): Promise<PluginLoad> => {
		const plugin = resolved.get(name);
		if (plugin !== undefined) return { loaded: true, plugin };
		const known = failures.find(name);
		if (known !== undefined) return { loaded: false, failure: known };
		const load = loads.get(name) ?? (await discovered.load(name));
		if (!load.loaded) return rejected(load.failure);
		const incompatible = incompatibleWorkbench(load.plugin, workbenchVersion);
		if (incompatible !== undefined) return rejected(incompatible);
		const outcome = await resolveDependencies(load.plugin);
		if (!outcome.resolved) return rejected(outcome.failure);
		resolved.set(name, load.plugin);
		matchingOptionalDependencies.set(name, outcome.matchingOptional);
		activationOrder.push(load.plugin);
		return load;
	};

	const resolveDependencies = async (
		plugin: ValidPlugin,
	): Promise<DependencyOutcome> => {
		resolving.push(plugin.name);
		try {
			for (const [required, range] of plugin.requires) {
				const failure = await requirementFailure(plugin, required, range);
				if (failure !== undefined) return { resolved: false, failure };
			}
			const matchingOptional: string[] = [];
			for (const [dependency, range] of plugin.optional) {
				const outcome = await optionalDependency(plugin, dependency, range);
				if (outcome === "matching") matchingOptional.push(dependency);
				else if (outcome !== "absent")
					return { resolved: false, failure: outcome };
			}
			return { resolved: true, matchingOptional };
		} finally {
			resolving.pop();
		}
	};

	const requirementFailure = async (
		plugin: ValidPlugin,
		required: string,
		range: string,
	): Promise<LoadFailure | undefined> => {
		const requirement = `plugin ${quote(plugin.name)} requires plugin ${quote(required)}`;
		const cycle = cycles.get(plugin.name);
		if (cycle !== undefined && resolving.includes(required))
			return dependencyCycle(plugin, cycle);
		if (!loads.has(required)) {
			const state = discovered.isDiscovered(required)
				? "is not marked active"
				: "no plugin package provides";
			return {
				plugin: plugin.name,
				reason: "missing_dependency",
				detail: `${requirement} (${range}), which ${state}`,
			};
		}
		const requiredPlugin = await resolve(required);
		if (!requiredPlugin.loaded) {
			return cycle === undefined
				? dependencyNotLoaded(plugin, required, requiredPlugin.failure)
				: dependencyCycle(plugin, cycle);
		}
		const { version } = requiredPlugin.plugin;
		if (!Bun.semver.satisfies(version, range)) {
			return {
				plugin: plugin.name,
				reason: "version_mismatch",
				detail: `${requirement} in a version matching ${range}, but its version is ${version}`,
			};
		}
		return undefined;
	};

	const optionalDependency = async (
		plugin: ValidPlugin,
		dependency: string,
		range: string,
	): Promise<"matching" | "absent" | LoadFailure> => {
		const cycle = cycles.get(plugin.name);
		if (cycle !== undefined && resolving.includes(dependency))
			return dependencyCycle(plugin, cycle);
		const load = loads.get(dependency);
		if (load === undefined) return "absent";
		if (load.loaded && !isMatchingOptional(load, range)) {
			warnings.push({
				plugin: plugin.name,
				reason: "optional_dependency_mismatch",
				detail: `plugin ${quote(plugin.name)} uses plugin ${quote(dependency)} in a version matching ${range}, but its version is ${load.plugin.version}; it is treated as missing`,
			});
			return "absent";
		}
		if (!loadableLoads.has(dependency)) return "absent";
		const dependencyLoad = await resolve(dependency);
		if (dependencyLoad.loaded) return "matching";
		return cycle === undefined ? "absent" : dependencyCycle(plugin, cycle);
	};

	for (const name of enabledPlugins) await resolve(name);
	return {
		valid: [...loads.values()].flatMap((load) =>
			load.loaded ? [load.plugin] : [],
		),
		activationOrder,
		matchingOptionalDependencies,
		warnings,
	};
}

function incompatibleWorkbench(
	plugin: ValidPlugin,
	workbenchVersion: string,
): LoadFailure | undefined {
	if (plugin.workbench === null) return undefined;
	const unmet = unmetWorkbenchRange(plugin.workbench, workbenchVersion);
	if (unmet === undefined) return undefined;
	return {
		plugin: plugin.name,
		reason: "incompatible_workbench",
		detail: `plugin ${quote(plugin.name)} ${unmet}`,
	};
}

function compatible(
	loads: ReadonlyMap<string, PluginLoad>,
	workbenchVersion: string,
): ReadonlyMap<string, PluginLoad> {
	return new Map(
		[...loads].filter(
			([, load]) =>
				load.loaded &&
				incompatibleWorkbench(load.plugin, workbenchVersion) === undefined,
		),
	);
}

/**
 * The loads of the plugins that can load at all, taken from the loads that
 * loaded and whose `workbench` range meets the instance. Leaves out every
 * plugin that fails whatever the order: one in a cycle of required plugins,
 * and one whose required plugin is not marked active, cannot load or misses
 * its range. Such a plugin counts as missing to an optional dependency and so
 * closes no cycle (ADR-0074).
 */
function loadable(
	compatibleLoads: ReadonlyMap<string, PluginLoad>,
): ReadonlyMap<string, PluginLoad> {
	const requiredCycles = findDependencyCycles(compatibleLoads, new Map());
	const candidates = new Map<string, ValidPlugin>();
	for (const [name, load] of compatibleLoads)
		if (load.loaded && !requiredCycles.has(name))
			candidates.set(name, load.plugin);
	let changed = true;
	while (changed) {
		changed = false;
		for (const [name, plugin] of candidates) {
			const unmet = [...plugin.requires].some(([required, range]) => {
				const dependency = candidates.get(required);
				return (
					dependency === undefined ||
					!Bun.semver.satisfies(dependency.version, range)
				);
			});
			if (unmet) {
				candidates.delete(name);
				changed = true;
			}
		}
	}
	return new Map(
		[...candidates].map(([name, plugin]) => [name, { loaded: true, plugin }]),
	);
}

function findDependencyCycles(
	loads: ReadonlyMap<string, PluginLoad>,
	optionalTargets: ReadonlyMap<string, PluginLoad>,
): ReadonlyMap<string, string> {
	const cycles = new Map<string, string>();
	for (const name of loads.keys()) {
		if (cycles.has(name)) continue;
		const members = shortestCycleThrough(name, loads, optionalTargets);
		if (members === undefined) continue;
		const cycle = [...members, name].join(" -> ");
		for (const member of members)
			if (!cycles.has(member)) cycles.set(member, cycle);
	}
	return cycles;
}

function shortestCycleThrough(
	start: string,
	loads: ReadonlyMap<string, PluginLoad>,
	optionalTargets: ReadonlyMap<string, PluginLoad>,
): readonly string[] | undefined {
	const paths = new Map<string, readonly string[]>([[start, [start]]]);
	for (const [name, path] of paths) {
		const load = loads.get(name);
		if (!load?.loaded) continue;
		for (const required of dependenciesOf(load.plugin, optionalTargets)) {
			if (required === start) return path;
			if (!paths.has(required)) paths.set(required, [...path, required]);
		}
	}
	return undefined;
}

function dependenciesOf(
	plugin: ValidPlugin,
	optionalTargets: ReadonlyMap<string, PluginLoad>,
): readonly string[] {
	const matchingOptional = [...plugin.optional].flatMap(
		([dependency, range]) =>
			isMatchingOptional(optionalTargets.get(dependency), range)
				? [dependency]
				: [],
	);
	return [...plugin.requires.keys(), ...matchingOptional];
}

/**
 * Whether an optional dependency counts as present: loaded in a version its
 * range allows. Any other optional dependency counts as missing.
 */
function isMatchingOptional(
	load: PluginLoad | undefined,
	range: string,
): boolean {
	return (
		load?.loaded === true && Bun.semver.satisfies(load.plugin.version, range)
	);
}

function dependencyCycle(plugin: ValidPlugin, cycle: string): LoadFailure {
	return {
		plugin: plugin.name,
		reason: "dependency_cycle",
		detail: `plugin ${quote(plugin.name)} is part of a dependency cycle: ${cycle}`,
	};
}

export function dependencyNotLoaded(
	plugin: ValidPlugin,
	required: string,
	cause: LoadFailure,
): LoadFailure {
	return {
		plugin: plugin.name,
		reason: "dependency_not_loaded",
		detail: `plugin ${quote(plugin.name)} requires plugin ${quote(required)}, which was not loaded: ${cause.detail}`,
	};
}
