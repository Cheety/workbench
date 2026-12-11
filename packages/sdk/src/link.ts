/**
 * A link type a plugin declares: the meaning of a directed link between two
 * objects in the same workspace. `name` is `<plugin>.<key>` (such as
 * `"acme/library.cites"`), where `<plugin>` is the declaring plugin's ID and
 * `<key>` consists of lowercase letters and digits, starting with a letter,
 * with single hyphens between them (1 to 50 characters).
 */
export type LinkTypeDefinition = {
	readonly name: string;
};

export function defineLinkType(
	definition: LinkTypeDefinition,
): LinkTypeDefinition {
	return definition;
}
