/**
 * A link type a plugin declares: the meaning of a link between two objects.
 * `name` is the plugin ID, a dot and the name of the link type in kebab-case,
 * such as `acme/library.cites`.
 */
export type LinkTypeDefinition = {
	readonly name: string;
};

export function defineLinkType(
	definition: LinkTypeDefinition,
): LinkTypeDefinition {
	return definition;
}
