import type { Schema } from "./operation.ts";

/**
 * A place a plugin declares in its contract so that other plugins contribute
 * to it, named after the plugin and a key in camelCase
 * (`acme/mail.signatures`). The kernel checks each contribution at start
 * against the schema in the definition of the declaring plugin.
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

/** A value a plugin contributes to an extension point of a plugin. */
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

/** A contribution the kernel accepted, as the declaring plugin reads it. */
export type AcceptedContribution<Contribution> = {
	readonly plugin: string;
	readonly value: Contribution;
};
