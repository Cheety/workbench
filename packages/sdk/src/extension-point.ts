import type { Schema } from "./schema.ts";

/**
 * A place a plugin declares in its contract and lists in
 * `PluginDefinition.extensionPoints` so other plugins can contribute values to
 * it. `plugin` is the declaring plugin's ID and `name` is a camelCase key of
 * at most 64 characters (such as `"signatures"`, addressed together with
 * `plugin` as `"acme/mail.signatures"`). The kernel checks each contribution
 * at start against `schema` in the declaring plugin's definition.
 */
export type ExtensionPoint<Contribution> = {
	readonly plugin: string;
	readonly name: string;
	readonly schema: Schema<Contribution>;
};

export function defineExtensionPoint<Contribution>(
	extensionPoint: ExtensionPoint<Contribution>,
): ExtensionPoint<Contribution> {
	return extensionPoint;
}

/**
 * A contribution a plugin offers to `extensionPoint`. If the declaring plugin
 * is inactive or its `schema` rejects `value` (or times out), the kernel drops
 * the contribution at start without failing the contributing plugin.
 */
export type ContributionDefinition<Contribution> = {
	readonly extensionPoint: ExtensionPoint<Contribution>;
	readonly value: Contribution;
};

export function contribute<Contribution>(
	extensionPoint: ExtensionPoint<Contribution>,
	value: Contribution,
): ContributionDefinition<Contribution> {
	return { extensionPoint, value };
}

/**
 * A contribution accepted at instance start, deeply frozen with `value` as
 * transformed by the extension point's schema and `plugin` naming the
 * contributing plugin.
 */
export type AcceptedContribution<Contribution> = {
	readonly plugin: string;
	readonly value: Contribution;
};
