import { quote } from "./quote.ts";
import {
	MAX_SCHEMA_NAME_LENGTH,
	PLUGIN_SCHEMA_PREFIX,
	PLUGIN_SCHEMA_SEPARATOR,
} from "./schema-name.ts";

/**
 * A publisher or a plugin name: lowercase letters and digits, single hyphens
 * between them. Without leading, trailing or double hyphens, replacing each
 * hyphen by an underscore keeps two IDs apart in their schema names (ADR-0043).
 */
export const PLUGIN_ID_SEGMENT_PATTERN = "[a-z0-9]+(?:-[a-z0-9]+)*";

export const PLUGIN_ID_SEPARATOR = "/";

/** `<publisher>/<name>`, as the CHECKs of the plugin columns in `core` take it. */
export const PLUGIN_ID_PATTERN = `${PLUGIN_ID_SEGMENT_PATTERN}${PLUGIN_ID_SEPARATOR}${PLUGIN_ID_SEGMENT_PATTERN}`;

const PLUGIN_ID = new RegExp(`^${PLUGIN_ID_PATTERN}$`);

const MAX_SEGMENTS_LENGTH =
	MAX_SCHEMA_NAME_LENGTH -
	PLUGIN_SCHEMA_PREFIX.length -
	PLUGIN_SCHEMA_SEPARATOR.length;

/** The longest plugin ID whose schema name Postgres keeps, in characters. */
export const MAX_PLUGIN_ID_LENGTH =
	MAX_SEGMENTS_LENGTH + PLUGIN_ID_SEPARATOR.length;

const PLUGIN_ID_FORMAT = `must be a publisher and a name joined by a slash, such as ${quote("workbench/reference")}, each of lowercase letters and digits, single hyphens between them`;

const PLUGIN_ID_LENGTH = `must be short enough for its schema name to have at most ${MAX_SCHEMA_NAME_LENGTH} bytes, at most ${MAX_SEGMENTS_LENGTH} letters, digits and hyphens in publisher and name together`;

/** What is wrong with the value as a plugin ID, or `undefined` if it is one. */
export function pluginIdProblem(value: unknown): string | undefined {
	if (typeof value !== "string" || !PLUGIN_ID.test(value))
		return PLUGIN_ID_FORMAT;
	if (value.length > MAX_PLUGIN_ID_LENGTH) return PLUGIN_ID_LENGTH;
	return undefined;
}

export function isPluginId(value: unknown): value is string {
	return pluginIdProblem(value) === undefined;
}
