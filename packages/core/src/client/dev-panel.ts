import type { ClientPlugins } from "./client-plugins.ts";
import type { ListedOverride } from "./overrides.ts";
import type { ListedRegistrations } from "./registrations-api.ts";

export type ShownRegistration = {
	readonly name: string;
	readonly title: string;
};

/** Everything an active plugin registers, on the server and in its client part. */
export type DevPanelPlugin = ListedRegistrations & {
	readonly views: readonly ShownRegistration[];
	readonly commands: readonly ShownRegistration[];
	readonly overrides: readonly Omit<ListedOverride, "plugin">[];
};

/**
 * The registrations of each active plugin, in the order the server lists the
 * plugins: views and commands as the shell loaded them, overrides under the
 * plugin that declares them.
 */
export function devPanelOf(
	registrations: readonly ListedRegistrations[],
	shell: Pick<ClientPlugins, "views" | "commands">,
	overrides: readonly ListedOverride[],
): readonly DevPanelPlugin[] {
	return registrations.map((registered) => {
		const isOwn = ({ id }: { readonly id: string }) =>
			id.startsWith(`${registered.plugin}.`);
		return {
			...registered,
			views: shell.views.filter(isOwn).map(shownAs),
			commands: shell.commands.filter(isOwn).map(shownAs),
			overrides: overrides
				.filter(({ plugin }) => plugin === registered.plugin)
				.map(({ kind, target, replacement, isApproved }) => ({
					kind,
					target,
					replacement,
					isApproved,
				})),
		};
	});
}

function shownAs({
	id,
	title,
}: {
	readonly id: string;
	readonly title: string;
}): ShownRegistration {
	return { name: id, title };
}
