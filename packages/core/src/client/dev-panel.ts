import type { ClientPlugins } from "./client-plugins.ts";
import type { ListedOverride } from "./overrides.ts";
import type { ListedRegistrations } from "./registrations-api.ts";

export type ShownRegistration = {
	readonly name: string;
	readonly title: string;
};

export type DevPanelPlugin = ListedRegistrations & {
	readonly views: readonly ShownRegistration[];
	readonly commands: readonly ShownRegistration[];
	readonly overrides: readonly Omit<ListedOverride, "plugin">[];
};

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
