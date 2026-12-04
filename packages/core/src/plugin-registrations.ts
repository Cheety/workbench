import {
	defineRight,
	OPERATION_KINDS,
	type OperationKind,
} from "@workbench/sdk";
import { z } from "zod";
import type { ListedContribution } from "./contribution-registry.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { comparePluginIds } from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";

/**
 * What an active plugin registers on the server, by name only: its schemas,
 * the values of its contributions and settings and its secrets stay out.
 */
export type PluginRegistrations = {
	readonly plugin: string;
	readonly operations: readonly {
		readonly name: string;
		readonly kind: OperationKind;
	}[];
	readonly extensionPoints: readonly {
		readonly name: string;
		readonly contributions: readonly { readonly plugin: string }[];
	}[];
	readonly events: readonly {
		readonly name: string;
		readonly version: number;
	}[];
	readonly subscriptions: readonly { readonly event: string }[];
};

export type RegistrationCatalog = readonly PluginRegistrations[];

export const NO_REGISTRATIONS: RegistrationCatalog = [];

/** The registrations of the active plugins, ordered by plugin ID. */
export function catalogRegistrations(
	active: readonly ValidPlugin[],
	contributions: readonly ListedContribution[],
): RegistrationCatalog {
	const byId = active.toSorted((left, right) =>
		comparePluginIds(left.name, right.name),
	);
	return byId.map((plugin) => ({
		plugin: plugin.name,
		operations: plugin.operations.map(({ name, kind }) => ({ name, kind })),
		extensionPoints: plugin.extensionPoints.map(({ name }) => ({
			name,
			contributions: contributions
				.filter(({ extensionPoint }) => extensionPoint === name)
				.map(({ plugin: contributor }) => ({ plugin: contributor })),
		})),
		events: plugin.events.map(({ name, version }) => ({ name, version })),
		subscriptions: plugin.subscriptions.map(({ event }) => ({ event })),
	}));
}

export const registrationRead = defineRight({
	name: "core.registration.read",
	defaultRoles: [],
});

const listedRegistrations = z.object({
	plugins: z.array(
		z.object({
			plugin: z.string(),
			operations: z.array(
				z.object({ name: z.string(), kind: z.enum(OPERATION_KINDS) }),
			),
			extensionPoints: z.array(
				z.object({
					name: z.string(),
					contributions: z.array(z.object({ plugin: z.string() })),
				}),
			),
			events: z.array(z.object({ name: z.string(), version: z.number() })),
			subscriptions: z.array(z.object({ event: z.string() })),
		}),
	),
});

export function listPluginRegistrationsOf(catalog: RegistrationCatalog) {
	return defineInstanceOperation({
		name: "listPluginRegistrations",
		kind: "query",
		right: registrationRead.name,
		input: z.object({}),
		output: listedRegistrations,
		execute: async () => ({ plugins: [...catalog] }),
	});
}
