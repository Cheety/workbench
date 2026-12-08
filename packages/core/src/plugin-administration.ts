import { defineRight, OperationError, type Sql } from "@workbench/sdk";
import { z } from "zod";
import {
	InvalidArtifactError,
	UnsafeArtifactError,
} from "./artifact-archive.ts";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { verifyArtifact } from "./plugin-artifacts.ts";
import {
	comparePluginIds,
	isPluginId,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";

type Requirements = Readonly<Record<string, string>>;

export type LoadedPlugin = {
	readonly plugin: string;
	readonly requires: Requirements;
};

export type LoadedPlugins = readonly LoadedPlugin[];

export const NO_LOADED_PLUGINS: LoadedPlugins = [];

export function catalogLoadedPlugins(
	active: readonly ValidPlugin[],
): LoadedPlugins {
	return active.map((plugin) => ({
		plugin: plugin.name,
		requires: Object.fromEntries(plugin.requires),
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

const installedRow = z.object({
	plugin: z.string(),
	version: z.string(),
	active: z.boolean(),
});

const artifactRow = z.object({
	plugin: z.string(),
	version: z.string(),
	artifact: z.instanceof(Uint8Array),
});

type ArtifactRow = z.infer<typeof artifactRow>;

const NO_REQUIREMENTS: Requirements = {};

const markedPluginAudit = (
	_input: unknown,
	{ plugin, version, digest }: MarkedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
});

export function pluginAdministrationOperationsOf(loaded: LoadedPlugins) {
	const isLoaded = (plugin: string): boolean =>
		loaded.some((running) => running.plugin === plugin);
	const requirementsOf = (row: ArtifactRow): Requirements => {
		const described = describedRequirements(row);
		if (described !== undefined) return described;
		return (
			loaded.find((running) => running.plugin === row.plugin)?.requires ??
			NO_REQUIREMENTS
		);
	};
	const mark = async (
		sql: Sql,
		plugin: string,
		isMarkedActive: boolean,
	): Promise<MarkedPlugin> => {
		// Serializes activating and deactivating, so that no concurrent call marks
		// active a plugin whose requirement this call marks inactive, or the reverse.
		await sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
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
	const unmetRequirements = async (
		sql: Sql,
		plugin: string,
	): Promise<readonly string[]> => {
		const { publisher, name } = pluginIdParts(pluginId(plugin));
		const [target] = z.tuple([artifactRow]).parse([
			...(await sql`
				SELECT publisher || '/' || name AS plugin, version, artifact
				FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}`),
		]);
		const requires = Object.entries(requirementsOf(target));
		if (requires.length === 0) return [];
		const installed = new Map(
			z
				.array(installedRow)
				.parse(
					await sql`
						SELECT publisher || '/' || name AS plugin, version, active
						FROM core.plugins`,
				)
				.map((row) => [row.plugin, row]),
		);
		return requires
			.toSorted(([left], [right]) => comparePluginIds(left, right))
			.flatMap(([required, range]) => {
				const requirement = `${quote(required)} (${range})`;
				// The plugin is already marked active here, and the loader refuses a
				// plugin requiring itself as a dependency cycle.
				if (required === target.plugin)
					return [`${requirement} is the plugin itself`];
				const found = installed.get(required);
				if (found === undefined) return [`${requirement} is not installed`];
				if (!found.active) return [`${requirement} is not marked active`];
				if (!Bun.semver.satisfies(found.version, range))
					return [`${requirement} is installed in version ${found.version}`];
				return [];
			});
	};
	const activeRequiring = async (
		sql: Sql,
		plugin: string,
	): Promise<readonly string[]> => {
		const active = z.array(artifactRow).parse(
			await sql`
				SELECT publisher || '/' || name AS plugin, version, artifact
				FROM core.plugins
				WHERE active`,
		);
		return active
			.filter((row) => Object.hasOwn(requirementsOf(row), plugin))
			.map((row) => row.plugin)
			.toSorted(comparePluginIds);
	};
	return {
		activatePlugin: defineInstanceOperation({
			name: "activatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: markedPlugin,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => {
				const marked = await mark(ctx.sql, plugin, true);
				const unmet = await unmetRequirements(ctx.sql, plugin);
				if (unmet.length > 0)
					throw new OperationError(
						"conflict",
						"plugin_requirements_unmet",
						`the plugin ${quote(plugin)} stays inactive while plugins it requires are not active in a matching version: ${unmet.join(", ")}; activate them first`,
					);
				return marked;
			},
		}),
		deactivatePlugin: defineInstanceOperation({
			name: "deactivatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: markedPlugin,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => {
				const marked = await mark(ctx.sql, plugin, false);
				const requiring = await activeRequiring(ctx.sql, plugin);
				if (requiring.length > 0)
					throw new OperationError(
						"conflict",
						"plugin_required",
						`the plugin ${quote(plugin)} stays active while the active plugins ${requiring.map(quote).join(", ")} require it; deactivate them first`,
					);
				return marked;
			},
		}),
	};
}

/**
 * The plugins an installed plugin requires as its artifact.json describes
 * them; undefined for an artifact that names no requirements because it was
 * built before the field existed, and none for an artifact the kernel would
 * refuse to load anyway.
 */
function describedRequirements({
	plugin,
	version,
	artifact,
}: ArtifactRow): Requirements | undefined {
	try {
		return verifyArtifact(artifact, { pluginId: plugin, version }).description
			.requires;
	} catch (error) {
		if (
			error instanceof InvalidArtifactError ||
			error instanceof UnsafeArtifactError
		)
			return NO_REQUIREMENTS;
		throw error;
	}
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
