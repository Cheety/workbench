import type { Schema } from "./operation.ts";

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

export type AcceptedContribution<Contribution> = {
	readonly plugin: string;
	readonly value: Contribution;
};
