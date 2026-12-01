import { z } from "zod";

const json = z.json();

export type JsonValue = z.infer<typeof json>;

/** The JSON Schema of a setting, as `core.listSettings` describes it. */
export type JsonSchema = Readonly<Record<string, JsonValue>>;

/**
 * The control the settings render for a setting, derived from its JSON
 * Schema: `json` for an object or a list, which the user edits as JSON text
 * and the server checks against the schema; `unsupported` for a shape no
 * control of the shell can hold.
 */
export type SettingField =
	| { readonly kind: "choice"; readonly choices: readonly JsonScalar[] }
	| { readonly kind: "switch" }
	| {
			readonly kind: "number";
			readonly isInteger: boolean;
			readonly minimum: number | null;
			readonly maximum: number | null;
	  }
	| {
			readonly kind: "text";
			readonly minLength: number | null;
			readonly maxLength: number | null;
	  }
	| { readonly kind: "json" }
	| { readonly kind: "unsupported" };

export type JsonScalar = string | number | boolean | null;

const choices = z
	.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
	.min(1);

const bound = z.number().nullable().catch(null);

const UNSUPPORTED: SettingField = { kind: "unsupported" };

export function settingFieldOf(schema: JsonSchema): SettingField {
	if (schema.enum !== undefined) {
		const parsed = choices.safeParse(schema.enum);
		return parsed.success
			? { kind: "choice", choices: parsed.data }
			: UNSUPPORTED;
	}
	switch (schema.type) {
		case "boolean":
			return { kind: "switch" };
		case "integer":
		case "number":
			return {
				kind: "number",
				isInteger: schema.type === "integer",
				minimum: bound.parse(schema.minimum ?? null),
				maximum: bound.parse(schema.maximum ?? null),
			};
		case "string":
			return {
				kind: "text",
				minLength: bound.parse(schema.minLength ?? null),
				maxLength: bound.parse(schema.maxLength ?? null),
			};
		case "object":
		case "array":
			return { kind: "json" };
		default:
			return UNSUPPORTED;
	}
}

/** The name of the form control that holds the value of a field. */
export const VALUE_FIELD = "value";

/**
 * The value the form of a field holds, or `undefined` when it holds none the
 * field can take, such as a file or a text that is no number.
 */
export function valueIn(
	field: SettingField,
	form: FormData,
): JsonValue | undefined {
	const entered = form.get(VALUE_FIELD);
	switch (field.kind) {
		case "switch":
			return entered !== null;
		case "choice":
			return typeof entered === "string"
				? field.choices[Number(entered)]
				: undefined;
		case "number": {
			if (typeof entered !== "string" || entered.trim() === "")
				return undefined;
			const number = Number(entered);
			return Number.isFinite(number) ? number : undefined;
		}
		case "text":
			return typeof entered === "string" ? entered : undefined;
		case "json":
			return typeof entered === "string" ? jsonIn(entered) : undefined;
		case "unsupported":
			return undefined;
	}
}

function jsonIn(text: string): JsonValue | undefined {
	try {
		return json.parse(JSON.parse(text));
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}
