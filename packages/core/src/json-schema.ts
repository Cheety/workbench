import { isRecord } from "./is-record.ts";

export type JsonSchema = Readonly<Record<string, unknown>>;

export type SchemaDirection = "input" | "output";

const JSON_SCHEMA_TARGET = "draft-2020-12";

const ANY_JSON: JsonSchema = {};

export function jsonSchemaReaderOf(
	schema: unknown,
	direction: SchemaDirection,
): () => JsonSchema {
	return findJsonSchemaReaderOf(schema, direction) ?? (() => ANY_JSON);
}

/**
 * The reader of the JSON Schema a Standard Schema describes itself as, or
 * `undefined` for a schema that offers none (Standard JSON Schema).
 */
export function findJsonSchemaReaderOf(
	schema: unknown,
	direction: SchemaDirection,
): (() => JsonSchema) | undefined {
	if (!isRecord(schema)) return undefined;
	const standard = schema["~standard"];
	if (!isRecord(standard) || !isRecord(standard.jsonSchema)) return undefined;
	const { jsonSchema } = standard;
	const convert = jsonSchema[direction];
	if (typeof convert !== "function") return undefined;
	return () => {
		const converted: unknown = convert.call(jsonSchema, {
			target: JSON_SCHEMA_TARGET,
		});
		if (!isRecord(converted)) throw new InvalidJsonSchemaError(direction);
		const { $schema: _dialect, ...described } = converted;
		return described;
	};
}

export class InvalidJsonSchemaError extends Error {
	constructor(direction: SchemaDirection) {
		super(
			`the ${direction} schema described itself as something other than a JSON Schema object`,
		);
		this.name = "InvalidJsonSchemaError";
	}
}
