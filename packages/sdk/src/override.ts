export const OVERRIDE_KINDS = ["view", "command"] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

/**
 * An override a plugin declares (at most 50 per plugin): replaces `target`,
 * the view or command `<plugin>.<id>` of another plugin (`<id>` in camelCase,
 * at most 64 characters), with `replacement`, the camelCase ID (at most 64
 * characters) of a view or command in its own client part. Active only while
 * the declaring plugin is active and the instance admin approves it.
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
