/**
 * A link type a plugin declares: the meaning of a directed link between two
 * objects in the same workspace. `name` is `<plugin>.<key>`, where `<plugin>`
 * is the declaring plugin's ID and `<key>` has at most 50 lowercase letters
 * and digits with single hyphens between them, such as `"acme/library.cites"`.
 */
export type LinkTypeDefinition = {
	readonly name: string;
};

export function defineLinkType(
	definition: LinkTypeDefinition,
): LinkTypeDefinition {
	return definition;
}
