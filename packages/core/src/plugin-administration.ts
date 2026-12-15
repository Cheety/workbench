import {
	defineOperationErrors,
	defineRight,
	OperationError,
	type Sql,
} from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import {
	findInstalledPluginSource,
	installedPluginSource,
} from "./installed-plugin-source.ts";
import type { LoadFailure } from "./load-failures.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { verifyArtifactDescription } from "./plugin-artifacts.ts";
import { pluginsWithDataDeletion } from "./plugin-data-deletions.ts";
import {
	comparePluginIds,
	isPluginId,
	type PluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import type { ValidPlugin } from "./plugin-manifest.ts";
import {
	activatePluginErrors,
	deactivatePluginErrors,
} from "./plugin-problems.ts";
import { findAvailableUpdates } from "./plugin-update-offers.ts";
import { quote } from "./quote.ts";
import { notifyInstalledPluginsChanged } from "./started-plugins.ts";
import { unmetWorkbenchRange } from "./workbench-version.ts";

type Requirements = Readonly<Record<string, string>>;

export type LoadedPlugin = {
	readonly plugin: string;
	readonly requires: Requirements;
};

export type AttemptedPlugins = {
	readonly loaded: readonly LoadedPlugin[];
	readonly rejected: readonly LoadFailure[];
};

export const NO_ATTEMPTED_PLUGINS: AttemptedPlugins = {
	loaded: [],
	rejected: [],
};

export function attemptedPluginsOf(
	active: readonly ValidPlugin[],
	rejected: readonly LoadFailure[],
): AttemptedPlugins {
	return {
		loaded: active.map((plugin) => ({
			plugin: plugin.name,
			requires: Object.fromEntries(plugin.requires),
		})),
		rejected,
	};
}

export function wasAttempted(
	{ loaded, rejected }: AttemptedPlugins,
	plugin: string,
): boolean {
	return (
		loaded.some((running) => running.plugin === plugin) ||
		rejected.some((failure) => failure.plugin === plugin)
	);
}

export function pluginNotInstalled(plugin: PluginId): OperationError {
	return new OperationError(
		"not_found",
		"plugin_not_installed",
		`the plugin ${quote(plugin)} is not installed`,
	);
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
	source: installedPluginSource,
	isMarkedActive: z.boolean(),
	isRestartPending: z.boolean(),
});

type MarkedPlugin = z.infer<typeof markedPlugin>;

const OPTIONAL_DEPENDENCY_STATES = [
	"active",
	"inactive",
	"not_installed",
	"version_mismatch",
] as const;

type OptionalDependencyState = (typeof OPTIONAL_DEPENDENCY_STATES)[number];

export const activatedPlugin = markedPlugin.extend({
	optionalDependencies: z.array(
		z.object({
			plugin: z.string(),
			range: z.string(),
			state: z.enum(OPTIONAL_DEPENDENCY_STATES),
		}),
	),
});

type OptionalDependency = z.infer<
	typeof activatedPlugin
>["optionalDependencies"][number];

const markedRow = z.object({ version: z.string(), digest: z.string() });

const installedRow = z.object({
	plugin: z.string(),
	version: z.string(),
	active: z.boolean(),
});

const restartRow = installedRow.extend({ is_updated: z.boolean() });

const artifactRow = z.object({
	plugin: z.string(),
	version: z.string(),
	artifact: z.instanceof(Uint8Array),
});

type ArtifactRow = z.infer<typeof artifactRow>;

const NO_REQUIREMENTS: Requirements = {};

type Dependencies = {
	readonly requires: Requirements;
	readonly optional: Requirements;
};

const listedRow = z.object({
	publisher: z.string(),
	name: z.string(),
	version: z.string(),
	active: z.boolean(),
	is_updated: z.boolean(),
	has_no_more_updates: z.boolean(),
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
	hasNoMoreUpdates: z.boolean(),
	availableUpdate: z
		.object({ version: z.string(), digest: z.string() })
		.nullable(),
	downgrades: z.array(
		z.object({ version: z.string(), takenAt: z.iso.datetime() }),
	),
});

const downgradeRow = z.object({
	plugin: z.string(),
	version: z.string(),
	artifact: z.instanceof(Uint8Array),
	taken_at: z.date(),
});

type Downgrade = { readonly version: string; readonly takenAt: string };

export const installedPlugins = z.object({
	isRestartPending: z.boolean(),
	plugins: z.array(installedPlugin),
});

const pendingPlugin = z.object({
	plugin: z.string(),
	isMarkedActive: z.boolean(),
});

type PendingPlugin = z.infer<typeof pendingPlugin>;

type Marking = "active" | "inactive";

const restartStatus = z.object({
	isRestartPending: z.boolean(),
	pendingPlugins: z.array(pendingPlugin),
});

const markedPluginAudit = (
	_input: unknown,
	{ plugin, version, digest, source }: MarkedPlugin,
): AuditSubject => ({
	...NO_AUDIT_SUBJECT,
	plugin: { plugin, version, digest },
	source,
});

export function pluginAdministrationOperationsOf(
	attempted: AttemptedPlugins,
	workbenchVersion: string,
) {
	const { loaded, rejected } = attempted;
	const isLoaded = (plugin: string): boolean =>
		loaded.some((running) => running.plugin === plugin);
	const findLoadFailure = (plugin: string): LoadFailure | undefined =>
		rejected.find((failure) => failure.plugin === plugin);
	const isRestartPending = ({
		plugin,
		isMarkedActive,
	}: PendingPlugin): boolean =>
		isMarkedActive !== wasAttempted(attempted, plugin);
	const pendingPluginsOf = async (
		sql: Sql,
	): Promise<readonly PendingPlugin[]> => {
		const installed = z.array(restartRow).parse(
			await sql`
				SELECT publisher || '/' || name AS plugin, version, active,
					(active AND replaced_version IS NOT NULL)
						OR snapshot_to_restore IS NOT NULL AS is_updated
				FROM core.plugins`,
		);
		const dataDeletions = new Set(await pluginsWithDataDeletion(sql));
		const isInstalled = new Set(installed.map((row) => row.plugin));
		const uninstalled = new Set(
			[
				...loaded.map((running) => running.plugin),
				...rejected.map((failure) => failure.plugin),
				...dataDeletions,
			].filter((plugin) => !isInstalled.has(plugin)),
		);
		return [
			...installed
				.filter(
					(row) =>
						isRestartPending({
							plugin: row.plugin,
							isMarkedActive: row.active,
						}) ||
						row.is_updated ||
						dataDeletions.has(row.plugin),
				)
				.map((row) => ({ plugin: row.plugin, isMarkedActive: row.active })),
			...[...uninstalled].map((plugin) => ({ plugin, isMarkedActive: false })),
		].toSorted((a, b) => comparePluginIds(a.plugin, b.plugin));
	};
	const mark = async (
		sql: Sql,
		plugin: PluginId,
		marking: Marking,
	): Promise<MarkedPlugin> => {
		const isMarkedActive = marking === "active";
		await sql`LOCK TABLE core.plugins IN SHARE ROW EXCLUSIVE MODE`;
		const { publisher, name } = pluginIdParts(plugin);
		const [marked] = z
			.array(markedRow)
			.max(1)
			.parse(
				await sql`
					UPDATE core.plugins SET active = ${isMarkedActive}
					WHERE publisher = ${publisher} AND name = ${name}
					RETURNING version, digest`,
			);
		if (marked === undefined) throw pluginNotInstalled(plugin);
		const source = await findInstalledPluginSource(sql, plugin);
		await notifyInstalledPluginsChanged(sql);
		return {
			plugin,
			...marked,
			source,
			isMarkedActive,
			isRestartPending: isRestartPending({ plugin, isMarkedActive }),
		};
	};
	const dependenciesOf = async (
		sql: Sql,
		plugin: PluginId,
	): Promise<Dependencies> => {
		const { publisher, name } = pluginIdParts(plugin);
		const [target] = z.tuple([artifactRow]).parse([
			...(await sql`
				SELECT publisher || '/' || name AS plugin, version, artifact
				FROM core.plugins
				WHERE publisher = ${publisher} AND name = ${name}`),
		]);
		return dependenciesOfArtifact(target, loaded);
	};
	const unmetRequirements = async (
		sql: Sql,
		plugin: PluginId,
		requirements: Requirements,
	): Promise<readonly string[]> => {
		const requires = Object.entries(requirements);
		if (requires.length === 0) return [];
		const installed = await installedPluginsOf(sql);
		return requires
			.toSorted(([left], [right]) => comparePluginIds(left, right))
			.flatMap(([required, range]) => {
				const requirement = `${quote(required)} (${range})`;
				if (required === plugin) return [`${requirement} is the plugin itself`];
				const found = installed.get(required);
				if (found === undefined) return [`${requirement} is not installed`];
				if (!found.active) return [`${requirement} is not marked active`];
				if (!Bun.semver.satisfies(found.version, range))
					return [`${requirement} is installed in version ${found.version}`];
				return [];
			});
	};
	return {
		listInstalledPlugins: defineInstanceOperation({
			name: "listInstalledPlugins",
			kind: "query",
			right: pluginManage.name,
			input: z.object({}),
			output: installedPlugins,
			errors: defineOperationErrors({}),
			execute: async (_input, ctx) => {
				const dataDeletions = new Set(await pluginsWithDataDeletion(ctx.sql));
				const updates = new Map(
					(await findAvailableUpdates(ctx.sql)).map(
						({ plugin, version, digest }) => [plugin, { version, digest }],
					),
				);
				const downgrades = await downgradesOf(ctx.sql, workbenchVersion);
				const plugins = z
					.array(listedRow)
					.parse(
						await ctx.sql`
							SELECT publisher, name, version, active,
								(active AND replaced_version IS NOT NULL)
									OR snapshot_to_restore IS NOT NULL AS is_updated,
								source = 'added' AND source_id IS NULL AS has_no_more_updates
							FROM core.plugins`,
					)
					.map((row) => {
						const { publisher, name, version, active } = row;
						const plugin = `${publisher}/${name}`;
						const loadFailure = findLoadFailure(plugin);
						return {
							plugin,
							publisher,
							name,
							version,
							isMarkedActive: active,
							isLoaded: isLoaded(plugin),
							isRestartPending:
								isRestartPending({ plugin, isMarkedActive: active }) ||
								row.is_updated ||
								dataDeletions.has(plugin),
							loadFailure:
								loadFailure === undefined
									? null
									: { reason: loadFailure.reason },
							hasNoMoreUpdates: row.has_no_more_updates,
							availableUpdate: updates.get(plugin) ?? null,
							downgrades: dataDeletions.has(plugin)
								? []
								: (downgrades.get(plugin) ?? []).filter(
										(downgrade) =>
											Bun.semver.order(downgrade.version, version) < 0,
									),
						};
					})
					.toSorted((left, right) =>
						comparePluginIds(left.plugin, right.plugin),
					);
				return {
					isRestartPending: (await pendingPluginsOf(ctx.sql)).length > 0,
					plugins,
				};
			},
		}),
		activatePlugin: defineInstanceOperation({
			name: "activatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: activatedPlugin,
			errors: activatePluginErrors,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => {
				const marked = await mark(ctx.sql, plugin, "active");
				const { requires, optional } = await dependenciesOf(ctx.sql, plugin);
				const unmet = await unmetRequirements(ctx.sql, plugin, requires);
				if (unmet.length > 0)
					throw new OperationError(
						"conflict",
						"plugin_requirements_unmet",
						`the plugin ${quote(plugin)} stays inactive while plugins it requires are not active in a matching version: ${unmet.join(", ")}; activate them first`,
					);
				return {
					...marked,
					optionalDependencies: optionalDependenciesOf(
						optional,
						await installedPluginsOf(ctx.sql),
					),
				};
			},
		}),
		deactivatePlugin: defineInstanceOperation({
			name: "deactivatePlugin",
			kind: "mutation",
			right: pluginManage.name,
			input: namedPlugin,
			output: markedPlugin,
			errors: deactivatePluginErrors,
			auditSubject: markedPluginAudit,
			execute: async ({ plugin }, ctx) => {
				const marked = await mark(ctx.sql, plugin, "inactive");
				const requiring = await activePluginsRequiring(ctx.sql, plugin, loaded);
				if (requiring.length > 0)
					throw new OperationError(
						"conflict",
						"plugin_required",
						`the plugin ${quote(plugin)} stays active while the active plugins ${requiring.map(quote).join(", ")} require it; deactivate them first`,
					);
				return marked;
			},
		}),
		getRestartStatus: defineInstanceOperation({
			name: "getRestartStatus",
			kind: "query",
			right: pluginManage.name,
			input: z.object({}),
			output: restartStatus,
			errors: defineOperationErrors({}),
			execute: async (_input, ctx) => {
				const pendingPlugins = await pendingPluginsOf(ctx.sql);
				return {
					isRestartPending: pendingPlugins.length > 0,
					pendingPlugins,
				};
			},
		}),
	};
}

type InstalledRow = z.infer<typeof installedRow>;

async function installedPluginsOf(
	sql: Sql,
): Promise<ReadonlyMap<string, InstalledRow>> {
	return new Map(
		z
			.array(installedRow)
			.parse(
				await sql`
					SELECT publisher || '/' || name AS plugin, version, active
					FROM core.plugins`,
			)
			.map((row) => [row.plugin, row]),
	);
}

function optionalDependenciesOf(
	optional: Requirements,
	installed: ReadonlyMap<string, InstalledRow>,
): readonly OptionalDependency[] {
	return Object.entries(optional)
		.toSorted(([left], [right]) => comparePluginIds(left, right))
		.map(([plugin, range]) => ({
			plugin,
			range,
			state: optionalDependencyState(installed.get(plugin), range),
		}));
}

function optionalDependencyState(
	found: InstalledRow | undefined,
	range: string,
): OptionalDependencyState {
	if (found === undefined) return "not_installed";
	if (!found.active) return "inactive";
	if (!Bun.semver.satisfies(found.version, range)) return "version_mismatch";
	return "active";
}

async function downgradesOf(
	sql: Sql,
	workbenchVersion: string,
): Promise<ReadonlyMap<string, readonly Downgrade[]>> {
	const kept = z.array(downgradeRow).parse(
		await sql`
			SELECT DISTINCT ON (plugin, version) plugin, version, artifact, taken_at
			FROM core.plugin_snapshots
			ORDER BY plugin, version, taken_at DESC, id DESC`,
	);
	const byPlugin = new Map<string, Downgrade[]>();
	for (const { plugin, version, artifact, taken_at } of kept) {
		const unmet = await findUnmetWorkbenchRange(
			{ plugin, version, artifact },
			workbenchVersion,
		);
		if (unmet !== undefined) continue;
		byPlugin.set(plugin, [
			...(byPlugin.get(plugin) ?? []),
			{ version, takenAt: taken_at.toISOString() },
		]);
	}
	return new Map(
		[...byPlugin].map(([plugin, versions]) => [
			plugin,
			versions.toSorted((left, right) =>
				Bun.semver.order(right.version, left.version),
			),
		]),
	);
}

/**
 * Why the version of the instance misses the workbench range the artifact names,
 * or `undefined` if it names none, meets it or cannot be read; reading is left to
 * the checks that report an unreadable artifact.
 */
export async function findUnmetWorkbenchRange(
	{ plugin, version, artifact }: ArtifactRow,
	workbenchVersion: string,
): Promise<string | undefined> {
	const verification = await verifyArtifactDescription(artifact, {
		pluginId: plugin,
		version,
	});
	switch (verification.kind) {
		case "verified": {
			const { workbench } = verification.description;
			if (workbench === undefined) return undefined;
			return unmetWorkbenchRange(workbench, workbenchVersion);
		}
		case "invalid":
		case "unsafe":
			return undefined;
	}
}

type ActiveRequirement = {
	readonly plugin: string;
	readonly range: string;
};

export async function activeRequirementsOn(
	sql: Sql,
	plugin: PluginId,
	loaded: readonly LoadedPlugin[],
): Promise<readonly ActiveRequirement[]> {
	const active = z.array(artifactRow).parse(
		await sql`
			SELECT publisher || '/' || name AS plugin, version, artifact
			FROM core.plugins
			WHERE active`,
	);
	const requirements: ActiveRequirement[] = [];
	for (const row of active) {
		const range = (await requirementsOf(row, loaded))[plugin];
		if (range !== undefined) requirements.push({ plugin: row.plugin, range });
	}
	return requirements.toSorted((left, right) =>
		comparePluginIds(left.plugin, right.plugin),
	);
}

export async function activePluginsRequiring(
	sql: Sql,
	plugin: PluginId,
	loaded: readonly LoadedPlugin[],
): Promise<readonly string[]> {
	return (await activeRequirementsOn(sql, plugin, loaded)).map(
		(requiring) => requiring.plugin,
	);
}

async function requirementsOf(
	row: ArtifactRow,
	loaded: readonly LoadedPlugin[],
): Promise<Requirements> {
	return (await dependenciesOfArtifact(row, loaded)).requires;
}

async function dependenciesOfArtifact(
	row: ArtifactRow,
	loaded: readonly LoadedPlugin[],
): Promise<Dependencies> {
	const described = await describedDependencies(row);
	return {
		requires:
			described.requires ??
			loaded.find((running) => running.plugin === row.plugin)?.requires ??
			NO_REQUIREMENTS,
		optional: described.optional ?? NO_REQUIREMENTS,
	};
}

type DescribedDependencies = {
	readonly requires: Requirements | undefined;
	readonly optional: Requirements | undefined;
};

async function describedDependencies({
	plugin,
	version,
	artifact,
}: ArtifactRow): Promise<DescribedDependencies> {
	const verification = await verifyArtifactDescription(artifact, {
		pluginId: plugin,
		version,
	});
	switch (verification.kind) {
		case "verified": {
			const { requires, optional } = verification.description;
			return { requires, optional };
		}
		case "invalid":
		case "unsafe":
			return { requires: NO_REQUIREMENTS, optional: NO_REQUIREMENTS };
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
	errors: defineOperationErrors({}),
	auditSubject: () => NO_AUDIT_SUBJECT,
	execute: async (_input, ctx) => {
		ctx.requestRestart();
		return {};
	},
});
