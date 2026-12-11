import type {
	EventDefinition,
	EventSubscription,
	EventSubscriptionCapability,
	EventSubscriptionCapabilityName,
} from "./event.ts";
import type { ExecCapabilityName } from "./exec.ts";
import type {
	ContributionDefinition,
	ExtensionPoint,
} from "./extension-point.ts";
import type { CronJobDefinition, JobDefinition } from "./job.ts";
import type { LinkTypeDefinition } from "./link.ts";
import type { OperationDefinition, RightDefinition } from "./operation.ts";
import type { OverrideDefinition } from "./override.ts";
import type { SECRETS_CAPABILITY } from "./secret.ts";
import type { ServiceImplementation } from "./service.ts";
import type { SettingDefinition } from "./setting.ts";

export * from "./actor.ts";
export * from "./actor-id.ts";
export * from "./collab.ts";
export * from "./collab-events.ts";
export * from "./event.ts";
export * from "./exec.ts";
export * from "./extension-point.ts";
export * from "./job.ts";
export * from "./link.ts";
export * from "./object.ts";
export * from "./operation.ts";
export * from "./operation-invoker.ts";
export * from "./operation-name.ts";
export * from "./override.ts";
export * from "./realtime.ts";
export * from "./schema.ts";
export * from "./secret.ts";
export * from "./service.ts";
export * from "./setting.ts";
export * from "./shortcut.ts";
export * from "./sql.ts";
export * from "./user-events.ts";
export * from "./workspace-events.ts";
export * from "./workspace-id.ts";

export const DATABASE_CAPABILITY = "database";

/**
 * Granted under `DATABASE_CAPABILITY`: `schema` is the Postgres schema
 * `plugin_<publisher>__<name>` of the plugin with `"_"` in place of `"-"` in
 * `<publisher>` and `<name>` (such as `plugin_workbench__default_layout` for
 * `workbench/default-layout`), migrated before `activate` runs.
 */
export type DatabaseCapability = {
	readonly schema: string;
};

/**
 * Self-description of a plugin checked by the kernel before activation. Its
 * version is the SemVer `version` of the plugin package's `package.json`, not
 * a field here.
 */
export type PluginManifest = {
	/**
	 * The plugin ID `<publisher>/<name>` (lowercase letters and digits with
	 * single hyphens in each part, short enough for a 63-byte Postgres schema
	 * name); must equal `workbench.plugin.name` in `package.json`.
	 */
	readonly name: string;
	/**
	 * Marks a built-in plugin as active when a fresh instance installs the
	 * built-in plugins on its first start; ignored afterwards and for plugins
	 * from any other source.
	 */
	readonly essential?: boolean;
	/**
	 * SemVer range (at most 256 characters) the version of the instance must
	 * satisfy; without it, every version does.
	 */
	readonly workbench?: string;
	/**
	 * Required plugins by plugin ID, each mapped to the SemVer range its active
	 * version must satisfy; each is activated before this plugin.
	 */
	readonly requires?: Readonly<Record<string, string>>;
	/**
	 * Optional dependencies by plugin ID, each mapped to a SemVer range and none
	 * also listed in `requires`. An active optional dependency whose version
	 * satisfies the range is activated before this plugin; if it is inactive or
	 * outside the range, this plugin still loads.
	 */
	readonly optional?: Readonly<Record<string, string>>;
	/**
	 * Capabilities the plugin needs; it receives no others, and `package.json`
	 * may declare migrations only when `"database"` is listed here.
	 */
	readonly capabilities?: readonly CapabilityName[];
	/**
	 * The Job-Klasse the plugin suggests for its jobs, such as `"heavy"`: lowercase
	 * letters and digits, single hyphens between them, at most 63 characters.
	 * The operator decides
	 * which Job-Klassen a Worker-Prozess runs; without one, every job of the
	 * plugin runs in the main process.
	 */
	readonly jobClass?: string;
};

/**
 * What `capability` hands out under each name the core offers. Secrets and
 * binaries are of `undefined`: a plugin declares them and uses them in an
 * operation, through `findSecret` and `exec`.
 */
export type Capabilities = {
	readonly [DATABASE_CAPABILITY]: DatabaseCapability;
	readonly [SECRETS_CAPABILITY]: undefined;
	readonly [binary: ExecCapabilityName]: undefined;
	readonly [
		subscription: EventSubscriptionCapabilityName
	]: EventSubscriptionCapability;
};

/** The name of a capability the core offers and a plugin can declare in its manifest. */
export type CapabilityName = keyof Capabilities;

export type PluginContext = {
	/**
	 * The capability the plugin declared under the name in its manifest, of
	 * the type `Capabilities` names for it. Under a name the SDK does not
	 * know, such as one only an instance offers, it is of `unknown`. Throws
	 * `UndeclaredCapabilityError` if the manifest does not declare the name.
	 */
	capability<Name extends CapabilityName>(name: Name): Capabilities[Name];
	capability(name: string): unknown;
	/**
	 * Plugin IDs from `manifest.optional` that are active in a version matching
	 * their SemVer range; each was activated before this plugin.
	 */
	readonly activeOptionalDependencies: ReadonlySet<string>;
};

/**
 * Thrown by `ctx.capability` in `activate`, and by `ctx.findSecret` and
 * `ctx.exec` in an operation, when `manifest.capabilities` does not list the
 * capability.
 */
export class UndeclaredCapabilityError extends Error {
	constructor(plugin: string, capability: string) {
		super(
			`plugin ${JSON.stringify(plugin)} did not declare the capability ${JSON.stringify(capability)} in its manifest`,
		);
		this.name = "UndeclaredCapabilityError";
	}
}

export type PluginDefinition = {
	readonly manifest: PluginManifest;
	readonly rights?: readonly RightDefinition[];
	readonly operations?: readonly OperationDefinition<unknown, unknown>[];
	readonly settings?: readonly SettingDefinition<unknown>[];
	readonly events?: readonly EventDefinition<unknown>[];
	readonly subscriptions?: readonly EventSubscription<unknown>[];
	readonly jobs?: readonly JobDefinition<unknown>[];
	readonly cronJobs?: readonly CronJobDefinition[];
	readonly linkTypes?: readonly LinkTypeDefinition[];
	readonly services?: readonly ServiceImplementation<unknown>[];
	readonly extensionPoints?: readonly ExtensionPoint<unknown>[];
	readonly contributions?: readonly ContributionDefinition<unknown>[];
	readonly overrides?: readonly OverrideDefinition[];
	/**
	 * Called once at instance start, after the plugin's schema is migrated and
	 * every required plugin and matching active optional dependency is active.
	 * If it throws, rejects or does not settle within the instance's hook
	 * timeout, the plugin counts as not loaded and `deactivate` is never called
	 * for it, so it must release anything it acquired before failing.
	 */
	activate?(ctx: PluginContext): void | Promise<void>;
	/**
	 * Called once at instance shutdown, in reverse activation order and only if
	 * `activate` succeeded. It has the instance's hook timeout to settle; after
	 * that the instance proceeds with shutdown.
	 */
	deactivate?(): void | Promise<void>;
};

/**
 * Declares a plugin; exported as the default export of the module
 * `package.json` names under `workbench.plugin.entry`. Anchors the type only;
 * the kernel validates the definition at load time.
 */
export function definePlugin(definition: PluginDefinition): PluginDefinition {
	return definition;
}
