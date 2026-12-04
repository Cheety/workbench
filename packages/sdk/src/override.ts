export const OVERRIDE_KINDS = ["view", "command"] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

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
