import { quote } from "./quote.ts";

declare const schemaNameBrand: unique symbol;

export type SchemaName = string & { readonly [schemaNameBrand]: true };

export const MAX_SCHEMA_NAME_LENGTH = 63;

export const PLUGIN_SCHEMA_PREFIX = "plugin_";

/** Stands for the slash of a plugin ID, which no schema name may contain. */
export const PLUGIN_SCHEMA_SEPARATOR = "__";

export const SCHEMA_NAME_PATTERN = `^[a-z][a-z0-9_]{0,${MAX_SCHEMA_NAME_LENGTH - 1}}$`;

const SCHEMA_NAME = new RegExp(SCHEMA_NAME_PATTERN);

export class InvalidSchemaNameError extends Error {
	constructor(value: string) {
		super(
			`schema name ${quote(value)} must consist of at most ${MAX_SCHEMA_NAME_LENGTH} lowercase letters, digits and underscores and start with a letter`,
		);
		this.name = "InvalidSchemaNameError";
	}
}

export function schemaName(value: string): SchemaName {
	if (!SCHEMA_NAME.test(value)) throw new InvalidSchemaNameError(value);
	return value as SchemaName;
}

export const CORE_SCHEMA = schemaName("core");

/** `plugin_<publisher>__<name>`, with `_` for `-`; throws InvalidSchemaNameError for a malformed or too long plugin ID. */
export function pluginSchemaName(plugin: string): SchemaName {
	return schemaName(
		`${PLUGIN_SCHEMA_PREFIX}${plugin.replace("/", PLUGIN_SCHEMA_SEPARATOR).replaceAll("-", "_")}`,
	);
}
