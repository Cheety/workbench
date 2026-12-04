import { OVERRIDE_KINDS } from "@workbench/sdk";
import type { Locale } from "@workbench/sdk/client";
import { z } from "zod";
import {
	type ClientPluginLoaders,
	type ClientPlugins,
	loadClientPlugins,
} from "./client-plugins.ts";
import { callOperation, type Session } from "./session.ts";

const listedOverrideSchema = z.object({
	plugin: z.string(),
	kind: z.enum(OVERRIDE_KINDS),
	target: z.string(),
	replacement: z.string(),
	isApproved: z.boolean(),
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
	return z.object({ overrides: z.array(listedOverrideSchema) }).parse(output)
		.overrides;
}

export type ShellPluginSources = {
	readonly activePlugins: () => Promise<readonly string[]>;
	readonly overrides: () => Promise<readonly ListedOverride[]>;
};

export async function loadShellPlugins(
	sources: ShellPluginSources,
	loaders: ClientPluginLoaders,
	locale: Locale,
): Promise<ClientPlugins> {
	const [loaded, overrides] = await Promise.all([
		sources
			.activePlugins()
			.then((active) => loadClientPlugins(loaders, active, locale)),
		sources.overrides(),
	]);
	return applyOverrides(loaded, overrides);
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
