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

const BUILT_IN_PUBLISHER = "workbench";

export function isReservedPublisher(publisher: string): boolean {
	return publisher === BUILT_IN_PUBLISHER;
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

// By code units rather than localeCompare, whose order depends on the ICU
// locale of the runtime (as byOperationName in operation-registry.ts).
export function comparePluginIds(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}
