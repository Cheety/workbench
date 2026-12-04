import { OVERRIDE_KINDS } from "@workbench/sdk";
import { z } from "zod";
import type { ClientPlugins } from "./client-plugins.ts";
import { callOperation, type Session } from "./session.ts";

const listedOverrideSchema = z.object({
	plugin: z.string(),
	kind: z.enum(OVERRIDE_KINDS),
	target: z.string(),
	replacement: z.string(),
	isApproved: z.boolean(),
});

/** An override an active plugin declares, as `core.listOverrides` lists it. */
export type ListedOverride = z.infer<typeof listedOverrideSchema>;

export async function listOverrides(
	session: Session,
): Promise<readonly ListedOverride[]> {
	return z
		.object({ overrides: z.array(listedOverrideSchema) })
		.parse(
			await callOperation(session, "/api/operations/core.listOverrides", {}),
		).overrides;
}

/**
 * The views and commands of the plugins with each approved override applied:
 * the replaced view or command keeps its name, so saved layouts, `openView`
 * and personal shortcuts reach the replacement; a view also keeps its allowed
 * regions, a command its default shortcut.
 */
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
