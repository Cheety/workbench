import type { Schema } from "./operation.ts";

export const SETTING_LEVELS = ["instance", "workspace", "user"] as const;
export type SettingLevel = (typeof SETTING_LEVELS)[number];

/**
 * A setting a plugin declares. The core lists it under `<plugin>.<key>`,
 * describes its value as the JSON Schema its schema offers (Standard JSON
 * Schema, which zod 4 provides), accepts values only on the given levels and
 * falls back to the default where no level has one. The default is a JSON
 * value the schema accepts.
 */
export type SettingDefinition<Value> = {
	readonly key: string;
	readonly schema: Schema<Value>;
	readonly levels: readonly SettingLevel[];
	readonly default: Value;
};

export function defineSetting<Value>(
	definition: SettingDefinition<Value>,
): SettingDefinition<Value> {
	return definition;
}
