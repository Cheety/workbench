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

export type DatabaseCapability = {
	readonly schema: string;
};

export type PluginManifest = {
	readonly name: string;
	readonly essential?: boolean;
	readonly workbench?: string;
	readonly requires?: Readonly<Record<string, string>>;
	readonly optional?: Readonly<Record<string, string>>;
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
	readonly activeOptionalDependencies: ReadonlySet<string>;
};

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
	activate?(ctx: PluginContext): void | Promise<void>;
	deactivate?(): void | Promise<void>;
};

export function definePlugin(definition: PluginDefinition): PluginDefinition {
	return definition;
}
