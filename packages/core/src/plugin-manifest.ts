import {
	DATABASE_CAPABILITY,
	type PluginContext,
	SECRETS_CAPABILITY,
} from "@workbench/sdk";
import { isExecCapability } from "./binaries.ts";
import {
	type DeclaredContribution,
	type DeclaredExtensionPoint,
	readContributions,
	readExtensionPoints,
} from "./contribution-registry.ts";
import {
	isEventSubscriptionCapability,
	type RegisteredEvent,
	type RegisteredSubscription,
	readEvents,
	readSubscriptions,
} from "./event-registry.ts";
import { isRecord } from "./is-record.ts";
import { type RegisteredJob, readJobs } from "./job-registry.ts";
import { readLinkTypes } from "./link-types.ts";
import type { LoadFailureReason } from "./load-failures.ts";
import {
	type RegisteredOperation,
	readOperations,
} from "./operation-registry.ts";
import { type DeclaredOverride, readOverrides } from "./overrides.ts";
import { pluginOwner } from "./owner.ts";
import { isPluginId, pluginIdProblem } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import { readRights } from "./rights.ts";
import type { Migration } from "./schema-migrations.ts";
import { type RegisteredService, readServices } from "./service-registry.ts";
import { type DeclaredSetting, readSettings } from "./settings.ts";
import { isJobClass, JOB_CLASS_EXPECTATION } from "./worker-jobs.ts";

const SEMVER_VERSION =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const VERSION_PART = String.raw`(?:0|[1-9]\d*|[xX*])`;
const PARTIAL_VERSION = String.raw`${VERSION_PART}(?:\.${VERSION_PART}(?:\.${VERSION_PART}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?`;
const COMPARATOR = String.raw`(?:(?:\^|~|>=|<=|>|<|=)\s*)?${PARTIAL_VERSION}`;
const COMPARATOR_SET = String.raw`${COMPARATOR}(?:\s+${COMPARATOR})*`;
const SEMVER_RANGE = new RegExp(
	String.raw`^\s*${COMPARATOR_SET}(?:\s*\|\|\s*${COMPARATOR_SET})*\s*$`,
);
const MAX_SEMVER_RANGE_LENGTH = 256;

declare const semVerVersionBrand: unique symbol;
declare const semVerRangeBrand: unique symbol;

/** A version such as `1.2.0`, as isSemVerVersion accepts it. */
export type SemVerVersion = string & { readonly [semVerVersionBrand]: true };

/** A range such as `^1.2.0`, as isSemVerRange accepts it. */
export type SemVerRange = string & { readonly [semVerRangeBrand]: true };

export const BUILT_IN_CAPABILITIES: readonly string[] = [
	DATABASE_CAPABILITY,
	SECRETS_CAPABILITY,
];

export type ValidPlugin = {
	readonly name: string;
	readonly version: SemVerVersion;
	readonly essential: boolean;
	readonly workbench: SemVerRange | null;
	readonly jobClass: string | null;
	readonly requires: ReadonlyMap<string, string>;
	readonly optional: ReadonlyMap<string, string>;
	readonly capabilities: readonly string[];
	readonly operations: readonly RegisteredOperation[];
	readonly settings: readonly DeclaredSetting[];
	readonly events: readonly RegisteredEvent[];
	readonly subscriptions: readonly RegisteredSubscription[];
	readonly jobs: readonly RegisteredJob[];
	readonly linkTypes: readonly string[];
	readonly services: readonly RegisteredService[];
	readonly extensionPoints: readonly DeclaredExtensionPoint[];
	readonly contributions: readonly DeclaredContribution[];
	readonly overrides: readonly DeclaredOverride[];
	loadMigrations(): Promise<readonly Migration[]>;
	activate(ctx: PluginContext): Promise<void>;
	deactivate(): Promise<void>;
};

export type UnvalidatedPlugin = {
	readonly declaredId: string;
	readonly version: unknown;
	readonly definition: unknown;
	readonly loadMigrations: (() => Promise<readonly Migration[]>) | undefined;
};

export type InvalidPluginReason = Extract<
	LoadFailureReason,
	"invalid_manifest" | "invalid_plugin_id"
>;

export type PluginValidation =
	| { readonly valid: true; readonly plugin: ValidPlugin }
	| {
			readonly valid: false;
			readonly reason: InvalidPluginReason;
			readonly problems: readonly string[];
	  };

export async function validatePlugin(
	{ declaredId, version, definition, loadMigrations }: UnvalidatedPlugin,
	offeredCapabilities: readonly string[],
): Promise<PluginValidation> {
	if (!isRecord(definition)) {
		return {
			valid: false,
			reason: "invalid_manifest",
			problems: ["default export must be a plugin definition"],
		};
	}
	if (isRecord(definition.manifest) && !isPluginId(definition.manifest.name)) {
		return {
			valid: false,
			reason: "invalid_plugin_id",
			problems: [`manifest.name ${pluginIdProblem(definition.manifest.name)}`],
		};
	}
	const essential = readEssential(definition.manifest);
	const workbench = readWorkbench(definition.manifest);
	const jobClass = readJobClass(definition.manifest);
	const requires = readPluginRanges(definition.manifest, "requires");
	const optional = readPluginRanges(definition.manifest, "optional");
	const capabilities = readCapabilities(
		definition.manifest,
		offeredCapabilities,
	);
	const rights = readRights(pluginOwner(declaredId), definition.rights);
	const operations = readOperations(
		pluginOwner(declaredId),
		definition.operations,
		{ rights: rights.value, capabilities: capabilities.value },
	);
	const settings = await readSettings(declaredId, definition.settings);
	const events = readEvents(declaredId, definition.events);
	const subscriptions = readSubscriptions(
		declaredId,
		definition.subscriptions,
		capabilities.value,
	);
	const jobs = readJobs(pluginOwner(declaredId), {
		jobs: definition.jobs,
		cronJobs: definition.cronJobs,
	});
	const linkTypes = readLinkTypes(declaredId, definition.linkTypes);
	const services = readServices(declaredId, definition.services);
	const extensionPoints = readExtensionPoints(
		declaredId,
		definition.extensionPoints,
	);
	const contributions = readContributions(definition.contributions);
	const overrides = readOverrides(declaredId, definition.overrides);
	const problems = [
		...nameProblems(definition.manifest, declaredId),
		...essential.problems,
		...workbench.problems,
		...jobClass.problems,
		...requires.problems,
		...optional.problems,
		...bothRequiredAndOptional(requires.value, optional.value),
		...capabilities.problems,
		...migrationProblems(loadMigrations, capabilities.value),
		...hookProblems(definition, "activate"),
		...hookProblems(definition, "deactivate"),
		...rights.problems,
		...operations.problems,
		...settings.problems,
		...events.problems,
		...subscriptions.problems,
		...jobs.problems,
		...linkTypes.problems,
		...services.problems,
		...extensionPoints.problems,
		...contributions.problems,
		...overrides.problems,
	];
	if (!isSemVerVersion(version))
		problems.push("package.json version must be a SemVer version");
	if (!isSemVerVersion(version) || problems.length > 0)
		return { valid: false, reason: "invalid_manifest", problems };

	return {
		valid: true,
		plugin: {
			name: declaredId,
			version,
			essential: essential.value,
			workbench: workbench.value,
			jobClass: jobClass.value,
			requires: requires.value,
			optional: optional.value,
			capabilities: capabilities.value,
			operations: operations.value,
			settings: settings.value,
			events: events.value,
			subscriptions: subscriptions.value,
			jobs: jobs.value,
			linkTypes: linkTypes.value,
			services: services.value,
			extensionPoints: extensionPoints.value,
			contributions: contributions.value,
			overrides: overrides.value,
			loadMigrations: loadMigrations ?? (async () => []),
			activate: async (ctx) => {
				if (typeof definition.activate === "function")
					await definition.activate(ctx);
			},
			deactivate: async () => {
				if (typeof definition.deactivate === "function")
					await definition.deactivate();
			},
		},
	};
}

function nameProblems(
	manifest: unknown,
	declaredId: string,
): readonly string[] {
	if (!isRecord(manifest)) return ["manifest must be an object"];
	const { name } = manifest;
	if (typeof name !== "string" || name === declaredId) return [];
	return [
		`manifest.name ${quote(name)} differs from the plugin ID ${quote(declaredId)} that package.json declares`,
	];
}

type Read<Value> = {
	readonly value: Value;
	readonly problems: readonly string[];
};

function readEssential(manifest: unknown): Read<boolean> {
	const essential = isRecord(manifest) ? manifest.essential : undefined;
	if (essential === undefined) return { value: false, problems: [] };
	if (typeof essential !== "boolean")
		return {
			value: false,
			problems: ["manifest.essential must be true or false"],
		};
	return { value: essential, problems: [] };
}

function readJobClass(manifest: unknown): Read<string | null> {
	const jobClass = isRecord(manifest) ? manifest.jobClass : undefined;
	if (jobClass === undefined) return { value: null, problems: [] };
	if (!isJobClass(jobClass))
		return {
			value: null,
			problems: [`manifest.jobClass must be a name ${JOB_CLASS_EXPECTATION}`],
		};
	return { value: jobClass, problems: [] };
}

function readWorkbench(manifest: unknown): Read<SemVerRange | null> {
	const workbench = isRecord(manifest) ? manifest.workbench : undefined;
	if (workbench === undefined) return { value: null, problems: [] };
	if (!isSemVerRange(workbench))
		return {
			value: null,
			problems: ['manifest.workbench must be a SemVer range such as "^1.2.0"'],
		};
	return { value: workbench, problems: [] };
}

function readPluginRanges(
	manifest: unknown,
	field: "requires" | "optional",
): Read<ReadonlyMap<string, string>> {
	const ranges = isRecord(manifest) ? manifest[field] : undefined;
	if (ranges === undefined) return { value: new Map(), problems: [] };
	if (!isRecord(ranges)) {
		return {
			value: new Map(),
			problems: [`manifest.${field} must be an object`],
		};
	}
	const value = new Map<string, string>();
	const problems: string[] = [];
	for (const [plugin, range] of Object.entries(ranges)) {
		if (!isPluginId(plugin)) {
			problems.push(
				`manifest.${field} names ${quote(plugin)}, which is not a plugin ID`,
			);
		} else if (!isSemVerRange(range)) {
			problems.push(
				`manifest.${field}.${plugin} must be a SemVer range such as "^1.2.0"`,
			);
		} else {
			value.set(plugin, range);
		}
	}
	return { value, problems };
}

function bothRequiredAndOptional(
	requires: ReadonlyMap<string, string>,
	optional: ReadonlyMap<string, string>,
): readonly string[] {
	return [...optional.keys()]
		.filter((plugin) => requires.has(plugin))
		.map(
			(plugin) =>
				`manifest.optional names ${quote(plugin)}, which manifest.requires already names`,
		);
}

function readCapabilities(
	manifest: unknown,
	offered: readonly string[],
): Read<readonly string[]> {
	const capabilities = isRecord(manifest) ? manifest.capabilities : undefined;
	if (capabilities === undefined) return { value: [], problems: [] };
	if (
		!Array.isArray(capabilities) ||
		!capabilities.every((capability) => typeof capability === "string")
	) {
		return {
			value: [],
			problems: ["manifest.capabilities must be a list of capability names"],
		};
	}
	const declared: readonly string[] = [...new Set<string>(capabilities)];
	return {
		value: declared,
		problems: declared
			.filter(
				(capability) =>
					!offered.includes(capability) &&
					!isEventSubscriptionCapability(capability) &&
					!isExecCapability(capability),
			)
			.map(
				(capability) =>
					`manifest.capabilities names ${quote(capability)}, which this instance does not offer`,
			),
	};
}

function migrationProblems(
	loadMigrations: UnvalidatedPlugin["loadMigrations"],
	capabilities: readonly string[],
): readonly string[] {
	return loadMigrations === undefined ||
		capabilities.includes(DATABASE_CAPABILITY)
		? []
		: [
				`package.json declares migrations, but manifest.capabilities does not name ${quote(DATABASE_CAPABILITY)}`,
			];
}

function hookProblems(
	definition: Readonly<Record<string, unknown>>,
	hook: "activate" | "deactivate",
): readonly string[] {
	const value = definition[hook];
	return value === undefined || typeof value === "function"
		? []
		: [`${hook} must be a function`];
}

export function isSemVerRange(value: unknown): value is SemVerRange {
	return (
		typeof value === "string" &&
		value.length <= MAX_SEMVER_RANGE_LENGTH &&
		SEMVER_RANGE.test(value)
	);
}

function isSemVerVersion(value: unknown): value is SemVerVersion {
	return typeof value === "string" && SEMVER_VERSION.test(value);
}
