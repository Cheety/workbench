import { defineRight, OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import type { LoadFailure } from "./load-failures.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import {
	comparePluginIds,
	isPluginId,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";

export type LoadedPlugin = {
	readonly plugin: string;
	readonly requires: readonly string[];
};

/**
 * The plugins the kernel attempted at the start, which are exactly those
 * marked active then: the loaded ones and those it rejected with a load failure.
 */
export type AttemptedPlugins = {
	readonly loaded: readonly LoadedPlugin[];
	readonly rejected: readonly LoadFailure[];
};

export const NO_ATTEMPTED_PLUGINS: AttemptedPlugins = {
	loaded: [],
	rejected: [],
};

export function catalogAttemptedPlugins(
	active: readonly ValidPlugin[],
	rejected: readonly LoadFailure[],
): AttemptedPlugins {
	return {
		loaded: active.map((plugin) => ({
			plugin: plugin.name,
			requires: [...plugin.requires.keys()],
		})),
		rejected,
	};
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

const installedRow = z.object({
	publisher: z.string(),
	name: z.string(),
	version: z.string(),
	active: z.boolean(),
});

const installedPlugin = z.object({
	plugin: z.string(),
	publisher: z.string(),
	name: z.string(),
	version: z.string(),
	isMarkedActive: z.boolean(),
	isLoaded: z.boolean(),
	isRestartPending: z.boolean(),
	loadFailure: z.object({ reason: z.string() }).nullable(),
});

const installedPlugins = z.object({
	isRestartPending: z.boolean(),
	plugins: z.array(installedPlugin),
});

const markedPluginAudit = (
	_input: unknown,
	{ plugin, version, digest }: MarkedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
});

export function pluginAdministrationOperationsOf({
	loaded,
	rejected,
}: AttemptedPlugins) {
	const isLoaded = (plugin: string): boolean =>
		loaded.some((running) => running.plugin === plugin);
	const findLoadFailure = (plugin: string): LoadFailure | undefined =>
		rejected.find((failure) => failure.plugin === plugin);
	const wasAttempted = (plugin: string): boolean =>
		isLoaded(plugin) || findLoadFailure(plugin) !== undefined;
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
			isRestartPending: isMarkedActive !== wasAttempted(plugin),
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
		listInstalledPlugins: defineInstanceOperation({
			name: "listInstalledPlugins",
			kind: "query",
			right: pluginManage.name,
			input: z.object({}),
			output: installedPlugins,
			execute: async (_input, ctx) => {
				const plugins = z
					.array(installedRow)
					.parse(
						await ctx.sql`SELECT publisher, name, version, active FROM core.plugins`,
					)
					.map(({ publisher, name, version, active }) => {
						const plugin = `${publisher}/${name}`;
						const loadFailure = findLoadFailure(plugin);
						return {
							plugin,
							publisher,
							name,
							version,
							isMarkedActive: active,
							isLoaded: isLoaded(plugin),
							isRestartPending: active !== wasAttempted(plugin),
							loadFailure:
								loadFailure === undefined
									? null
									: { reason: loadFailure.reason },
						};
					})
					.toSorted((left, right) =>
						comparePluginIds(left.plugin, right.plugin),
					);
				return {
					isRestartPending: plugins.some((plugin) => plugin.isRestartPending),
					plugins,
				};
			},
		}),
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
