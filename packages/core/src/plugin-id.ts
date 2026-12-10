import { quote } from "./quote.ts";
import {
	MAX_SCHEMA_NAME_LENGTH,
	type SchemaName,
	schemaName,
} from "./schema-name.ts";

declare const pluginIdBrand: unique symbol;

export type PluginId = string & { readonly [pluginIdBrand]: true };

export type PluginIdParts = {
	readonly publisher: string;
	readonly name: string;
};

const PLUGIN_SCHEMA_PREFIX = "plugin_";

const PLUGIN_SCHEMA_SEPARATOR = "__";

export const PLUGIN_ID_SEGMENT_PATTERN = "[a-z0-9]+(?:-[a-z0-9]+)*";

export const PUBLISHER_PATTERN = new RegExp(`^${PLUGIN_ID_SEGMENT_PATTERN}$`);

export const PLUGIN_ID_SEPARATOR = "/";

export const PLUGIN_ID_PATTERN = `${PLUGIN_ID_SEGMENT_PATTERN}${PLUGIN_ID_SEPARATOR}${PLUGIN_ID_SEGMENT_PATTERN}`;

const PLUGIN_ID = new RegExp(`^${PLUGIN_ID_PATTERN}$`);

const MAX_SEGMENTS_LENGTH =
	MAX_SCHEMA_NAME_LENGTH -
	PLUGIN_SCHEMA_PREFIX.length -
	PLUGIN_SCHEMA_SEPARATOR.length;

export const MAX_PLUGIN_ID_LENGTH =
	MAX_SEGMENTS_LENGTH + PLUGIN_ID_SEPARATOR.length;

const PLUGIN_ID_FORMAT = `must be a publisher and a name joined by a slash, such as ${quote("workbench/reference")}, each of lowercase letters and digits, single hyphens between them`;

const PLUGIN_ID_LENGTH = `must be short enough for its schema name to have at most ${MAX_SCHEMA_NAME_LENGTH} bytes, at most ${MAX_SEGMENTS_LENGTH} letters, digits and hyphens in publisher and name together`;

function problemOfInvalid(value: unknown): string {
	return typeof value === "string" && PLUGIN_ID.test(value)
		? PLUGIN_ID_LENGTH
		: PLUGIN_ID_FORMAT;
}

export function isPluginId(value: unknown): value is PluginId {
	return (
		typeof value === "string" &&
		PLUGIN_ID.test(value) &&
		value.length <= MAX_PLUGIN_ID_LENGTH
	);
}

export function pluginIdProblem(value: unknown): string | undefined {
	return isPluginId(value) ? undefined : problemOfInvalid(value);
}

export class InvalidPluginIdError extends Error {
	constructor(value: string, problem: string) {
		super(`plugin ID ${quote(value)} ${problem}`);
		this.name = "InvalidPluginIdError";
	}
}

export function pluginId(value: string): PluginId {
	if (!isPluginId(value))
		throw new InvalidPluginIdError(value, problemOfInvalid(value));
	return value;
}

export function pluginIdParts(id: PluginId): PluginIdParts {
	const separator = id.indexOf(PLUGIN_ID_SEPARATOR);
	return {
		publisher: id.slice(0, separator),
		name: id.slice(separator + PLUGIN_ID_SEPARATOR.length),
	};
}

const BUILT_IN_PUBLISHER = "workbench";

export function isReservedPublisher(publisher: string): boolean {
	return publisher === BUILT_IN_PUBLISHER;
}

/**
 * The prefix `<plugin>.` of every name a plugin owns in a table of the core:
 * its link types, settings, jobs, rights and shortcuts.
 */
export function ownedNamePrefix(plugin: string): string {
	return `${plugin}.`;
}

export function pluginSchemaName(plugin: string): SchemaName {
	const { publisher, name } = pluginIdParts(pluginId(plugin));
	return schemaName(
		`${PLUGIN_SCHEMA_PREFIX}${publisher}${PLUGIN_SCHEMA_SEPARATOR}${name}`.replaceAll(
			"-",
			"_",
		),
	);
}

export function comparePluginIds(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}
