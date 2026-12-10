import { OVERRIDE_KINDS } from "@workbench/sdk";
import type { Locale } from "@workbench/sdk/client";
import { z } from "zod";
import {
	type ActivePlugin,
	type ClientPlugins,
	clientPluginsOf,
} from "./client-plugins.ts";
import type { PluginChunks } from "./plugin-chunks.ts";
import { callOperation, type Session } from "./session.ts";

const listedOverrideSchema = z.object({
	plugin: z.string(),
	kind: z.enum(OVERRIDE_KINDS),
	target: z.string(),
	replacement: z.string(),
	isApproved: z.boolean(),
});

export const overrideListSchema = z.object({
	overrides: z.array(listedOverrideSchema),
});

export type ListedOverride = z.infer<typeof listedOverrideSchema>;

export async function listOverrides(
	session: Session,
): Promise<readonly ListedOverride[]> {
	return listedOverridesOf(
		await callOperation(session, "/api/operations/core.listOverrides", {}),
	);
}

export function listedOverridesOf(output: unknown): readonly ListedOverride[] {
	return overrideListSchema.parse(output).overrides;
}

export type ShellPluginSources = {
	readonly activePlugins: () => Promise<readonly ActivePlugin[]>;
	readonly overrides: () => Promise<readonly ListedOverride[]>;
};

export async function loadShellPlugins(
	sources: ShellPluginSources,
	chunks: PluginChunks,
	locale: Locale,
): Promise<ClientPlugins> {
	const [active, overrides] = await Promise.all([
		sources.activePlugins(),
		sources.overrides(),
	]);
	return applyOverrides(clientPluginsOf(active, chunks, locale), overrides);
}

export function applyOverrides(
	plugins: ClientPlugins,
	overrides: readonly ListedOverride[],
): ClientPlugins {
	const replacements = new Map(
		overrides
			.filter(({ isApproved }) => isApproved)
			.map(({ kind, target, plugin, replacement }) => [
				`${kind} ${target}`,
				`${plugin}.${replacement}`,
			]),
	);
	const replacementOf = <Shown extends { readonly id: string }>(
		kind: ListedOverride["kind"],
		shown: readonly Shown[],
		replaced: Shown,
	): Shown | undefined => {
		const name = replacements.get(`${kind} ${replaced.id}`);
		return shown.find(({ id }) => id === name);
	};
	return {
		...plugins,
		views: plugins.views.map((view) => {
			const replacement = replacementOf("view", plugins.views, view);
			return replacement === undefined
				? view
				: {
						...view,
						title: replacement.title,
						component: replacement.component,
					};
		}),
		commands: plugins.commands.map((command) => {
			const replacement = replacementOf("command", plugins.commands, command);
			return replacement === undefined
				? command
				: {
						...command,
						title: replacement.title,
						action: replacement.action,
					};
		}),
	};
}
