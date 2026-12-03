import { isRecord } from "./is-record.ts";
import { MAX_PLUGIN_ID_LENGTH } from "./plugin-id.ts";
import { quote } from "./quote.ts";

const MAX_LINK_TYPE_KEY_LENGTH = 50;

/** The longest link type: a plugin ID, a dot and the longest key. */
export const MAX_LINK_TYPE_LENGTH =
	MAX_PLUGIN_ID_LENGTH + 1 + MAX_LINK_TYPE_KEY_LENGTH;

const LINK_TYPE_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type LinkTypesRead = {
	readonly value: readonly string[];
	readonly problems: readonly string[];
};

/**
 * The link types a plugin declares in `linkTypes`, each named
 * `<plugin>.<key>` with the key in kebab-case.
 */
export function readLinkTypes(
	plugin: string,
	declared: unknown,
): LinkTypesRead {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return { value: [], problems: ["linkTypes must be a list of link types"] };
	const value: string[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const name = isRecord(candidate) ? candidate.name : undefined;
		if (!isLinkTypeOf(plugin, name)) {
			problems.push(
				`linkTypes[${position}] must be named as a link type of plugin ${quote(plugin)}: the plugin ID, a dot and at most ${MAX_LINK_TYPE_KEY_LENGTH} lowercase letters and digits with single hyphens between them, such as ${quote(`${plugin}.derived-from`)}`,
			);
			continue;
		}
		if (value.includes(name)) {
			problems.push(`link type ${quote(name)} is declared more than once`);
			continue;
		}
		value.push(name);
	}
	return { value, problems };
}

function isLinkTypeOf(plugin: string, name: unknown): name is string {
	const prefix = `${plugin}.`;
	if (typeof name !== "string" || !name.startsWith(prefix)) return false;
	const key = name.slice(prefix.length);
	return key.length <= MAX_LINK_TYPE_KEY_LENGTH && LINK_TYPE_KEY.test(key);
}

export const NO_LINK_TYPES: ReadonlySet<string> = new Set();
