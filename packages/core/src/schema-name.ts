import { quote } from "./quote.ts";

declare const schemaNameBrand: unique symbol;

export type SchemaName = string & { readonly [schemaNameBrand]: true };

export const MAX_SCHEMA_NAME_LENGTH = 63;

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

function isSchemaName(value: string): value is SchemaName {
	return SCHEMA_NAME.test(value);
}

export function schemaName(value: string): SchemaName {
	if (!isSchemaName(value)) throw new InvalidSchemaNameError(value);
	return value;
}

export const CORE_SCHEMA = schemaName("core");
