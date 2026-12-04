export const OVERRIDE_KINDS = ["view", "command"] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

/**
 * An override a plugin declares: it replaces `target`, the view or command
 * `<plugin>.<id>` of another plugin, with its own view or command whose id in
 * its client part is `replacement`. It takes effect only while the instance
 * admin approves it.
 */
export type OverrideDefinition = {
	readonly kind: OverrideKind;
	readonly target: string;
	readonly replacement: string;
};

export function defineOverride(
	definition: OverrideDefinition,
): OverrideDefinition {
	return definition;
}
