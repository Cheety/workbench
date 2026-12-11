import type { Schema } from "./schema.ts";

export const SETTING_LEVELS = ["instance", "workspace", "user"] as const;
/**
 * Levels on which a setting may hold a value, from broadest to narrowest; a
 * later level overrides an earlier one unless the instance admin locks the
 * setting.
 */
export type SettingLevel = (typeof SETTING_LEVELS)[number];

/**
 * A setting a plugin declares. The core lists it under `<plugin>.<key>`,
 * describes its value as the JSON Schema its schema offers (Standard JSON
 * Schema, which zod 4 provides), accepts values only on the given levels and
 * falls back to the default where no level has one. The default is a JSON
 * value the schema accepts.
 */
export type SettingDefinition<Value> = {
	/** Key within the plugin in camelCase (at most 64 characters). */
	readonly key: string;
	readonly schema: Schema<Value>;
	/**
	 * Must list at least one `SettingLevel`, each at most once; otherwise the
	 * plugin is not loaded (`invalid_manifest`).
	 */
	readonly levels: readonly SettingLevel[];
	readonly default: Value;
};

export function defineSetting<Value>(
	definition: SettingDefinition<Value>,
): SettingDefinition<Value> {
	return definition;
}
