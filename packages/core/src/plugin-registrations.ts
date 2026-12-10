import {
	defineOperationErrors,
	defineRight,
	OPERATION_KINDS,
} from "@workbench/sdk";
import { z } from "zod";
import type { ListedContribution } from "./contribution-registry.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { comparePluginIds } from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";

const pluginRegistrations = z.object({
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
});

export type PluginRegistrations = z.infer<typeof pluginRegistrations>;

export type ActiveRegistrations = readonly PluginRegistrations[];

export const NO_REGISTRATIONS: ActiveRegistrations = [];

export function activeRegistrationsOf(
	active: readonly ValidPlugin[],
	contributions: readonly ListedContribution[],
): ActiveRegistrations {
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

export const listedRegistrations = z.object({
	plugins: z.array(pluginRegistrations),
});

export function listPluginRegistrationsOf(registrations: ActiveRegistrations) {
	return defineInstanceOperation({
		name: "listPluginRegistrations",
		kind: "query",
		right: registrationRead.name,
		input: z.object({}),
		output: listedRegistrations,
		errors: defineOperationErrors({}),
		execute: async () => ({ plugins: [...registrations] }),
	});
}
