/**
 * Whether a parsed JSON or YAML value is an object with string keys, so its
 * fields can be read; `null` and arrays are not.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
