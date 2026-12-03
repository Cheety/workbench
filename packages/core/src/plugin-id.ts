import { quote } from "./quote.ts";
import {
	MAX_SCHEMA_NAME_LENGTH,
	type SchemaName,
	schemaName,
} from "./schema-name.ts";

declare const pluginIdBrand: unique symbol;

/** `<publisher>/<name>`, checked by pluginId() or isPluginId(). */
export type PluginId = string & { readonly [pluginIdBrand]: true };

export type PluginIdParts = {
	readonly publisher: string;
	readonly name: string;
};

const PLUGIN_SCHEMA_PREFIX = "plugin_";

/** Stands for the slash of a plugin ID, which no schema name may contain. */
const PLUGIN_SCHEMA_SEPARATOR = "__";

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

export class InvalidPluginIdError extends Error {
	constructor(value: string, problem: string) {
		super(`plugin ID ${quote(value)} ${problem}`);
		this.name = "InvalidPluginIdError";
	}
}

/** The text as a plugin ID; throws InvalidPluginIdError if it is none. */
export function pluginId(value: string): PluginId {
	const problem = pluginIdProblem(value);
	if (problem !== undefined) throw new InvalidPluginIdError(value, problem);
	return value as PluginId;
}

export function pluginIdParts(id: PluginId): PluginIdParts {
	const separator = id.indexOf(PLUGIN_ID_SEPARATOR);
	return {
		publisher: id.slice(0, separator),
		name: id.slice(separator + PLUGIN_ID_SEPARATOR.length),
	};
}

/** The publisher of the built-in plugins, which no source may claim (ADR-0043). */
const BUILT_IN_PUBLISHER = "workbench";

/** Whether the publisher belongs to the built-in plugins, so no source or generated package may use it. */
export function isReservedPublisher(publisher: string): boolean {
	return publisher === BUILT_IN_PUBLISHER;
}

/** `plugin_<publisher>__<name>`, with `_` for `-`; throws InvalidPluginIdError if the text is no plugin ID. */
export function pluginSchemaName(plugin: string): SchemaName {
	const { publisher, name } = pluginIdParts(pluginId(plugin));
	return schemaName(
		`${PLUGIN_SCHEMA_PREFIX}${publisher}${PLUGIN_SCHEMA_SEPARATOR}${name}`.replaceAll(
			"-",
			"_",
		),
	);
}
