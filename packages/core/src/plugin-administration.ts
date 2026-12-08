import { defineRight, OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	comparePluginIds,
	isPluginId,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";

/** A plugin the kernel loaded at the start, with the plugin IDs its manifest requires. */
export type LoadedPlugin = {
	readonly plugin: string;
	readonly requires: readonly string[];
};

export type LoadedPlugins = readonly LoadedPlugin[];

export const NO_LOADED_PLUGINS: LoadedPlugins = [];

export function catalogLoadedPlugins(
	active: readonly ValidPlugin[],
): LoadedPlugins {
	return active.map((plugin) => ({
		plugin: plugin.name,
		requires: [...plugin.requires.keys()],
	}));
}

export const pluginManage = defineRight({
	name: "core.plugin.manage",
	defaultRoles: [],
});

const namedPlugin = z.object({
	plugin: z
		.string()
		.refine(isPluginId, "Not a plugin ID such as workbench/reference"),
});

const markedPlugin = z.object({
	plugin: z.string(),
	version: z.string(),
	digest: z.string(),
	isMarkedActive: z.boolean(),
	isRestartPending: z.boolean(),
});

type MarkedPlugin = z.infer<typeof markedPlugin>;

const markedRow = z.object({ version: z.string(), digest: z.string() });

const requiringRow = z.object({ plugin: z.string() });

const markedPluginAudit = (
	_input: unknown,
	{ plugin, version, digest }: MarkedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
});

/**
 * The operations that mark an installed plugin active or inactive in
 * `core.plugins`. The kernel loads what is marked active only at the next
 * start, so each answer says whether a restart is pending for the plugin.
 */
export function pluginAdministrationOperationsOf(loaded: LoadedPlugins) {
	const isLoaded = (plugin: string): boolean =>
		loaded.some((running) => running.plugin === plugin);
	const mark = async (
		sql: Sql,
		plugin: string,
		isMarkedActive: boolean,
	): Promise<MarkedPlugin> => {
		const { publisher, name } = pluginIdParts(pluginId(plugin));
		const [marked] = z
			.array(markedRow)
			.max(1)
			.parse(
				await sql`
					UPDATE core.plugins SET active = ${isMarkedActive}
					WHERE publisher = ${publisher} AND name = ${name}
					RETURNING version, digest`,
			);
		if (marked === undefined)
			throw new OperationError(
				"not_found",
				"plugin_not_installed",
				`the plugin ${quote(plugin)} is not installed`,
			);
		return {
			plugin,
			...marked,
			isMarkedActive,
			isRestartPending: isMarkedActive !== isLoaded(plugin),
		};
	};
	const activeRequiring = async (
		sql: Sql,
		plugin: string,
	): Promise<readonly string[]> => {
		const requiring = loaded
			.filter((running) => running.requires.includes(plugin))
			.map((running) => running.plugin);
		if (requiring.length === 0) return [];
		const rows = z.array(requiringRow).parse(
			await sql`
				SELECT publisher || '/' || name AS plugin FROM core.plugins
				WHERE active
					AND publisher || '/' || name IN (
						SELECT jsonb_array_elements_text(${JSON.stringify(requiring)}::text::jsonb)
					)
				FOR SHARE`,
		);
		return rows.map((row) => row.plugin).toSorted(comparePluginIds);
	};
	return {
		activatePlugin: defineInstanceOperation({
			name: "activatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: markedPlugin,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => mark(ctx.sql, plugin, true),
		}),
		deactivatePlugin: defineInstanceOperation({
			name: "deactivatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: markedPlugin,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => {
				const requiring = await activeRequiring(ctx.sql, plugin);
				if (requiring.length > 0)
					throw new OperationError(
						"conflict",
						"plugin_required",
						`the plugin ${quote(plugin)} stays active while the active plugins ${requiring.map(quote).join(", ")} require it; deactivate them first`,
					);
				return mark(ctx.sql, plugin, false);
			},
		}),
	};
}

export const instanceRestart = defineRight({
	name: "core.instance.restart",
	defaultRoles: [],
});

/**
 * Ends the instance process in order once the call has committed, as on
 * SIGTERM; the container's restart policy starts it again.
 */
export const restartInstanceOperation = defineInstanceOperation({
	name: "restartInstance",
	kind: "mutation",
	right: instanceRestart.name,
	input: z.object({}),
	output: z.object({}),
	auditSubject: () => NO_AUDIT_SUBJECT,
	execute: async (_input, ctx) => {
		ctx.requestRestart();
		return {};
	},
});
