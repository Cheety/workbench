import {
	isPluginId,
	PLUGIN_ID_PATTERN,
	type PluginId,
	pluginId,
	pluginSchemaName,
} from "./plugin-id.ts";
import { quote } from "./quote.ts";
import { CORE_SCHEMA, type SchemaName } from "./schema-name.ts";

export type Owner =
	| { readonly kind: "core" }
	| { readonly kind: "plugin"; readonly name: PluginId };

export const CORE_OWNER: Owner = { kind: "core" };

export const CORE_OWNER_NAME = "core";

export const OWNER_NAME_PATTERN = `(?:${CORE_OWNER_NAME}|${PLUGIN_ID_PATTERN})`;

export function isOwnerName(value: unknown): value is string {
	return value === CORE_OWNER_NAME || isPluginId(value);
}

/** The owner a plugin is; throws `InvalidPluginIdError` when `name` is no plugin ID. */
export function pluginOwner(name: string): Owner {
	return { kind: "plugin", name: pluginId(name) };
}

export function ownerName(owner: Owner): string {
	switch (owner.kind) {
		case "core":
			return CORE_OWNER_NAME;
		case "plugin":
			return owner.name;
	}
}

export function describeOwner(owner: Owner): string {
	switch (owner.kind) {
		case "core":
			return "the core";
		case "plugin":
			return `plugin ${quote(owner.name)}`;
	}
}

export function schemaOf(owner: Owner): SchemaName {
	switch (owner.kind) {
		case "core":
			return CORE_SCHEMA;
		case "plugin":
			return pluginSchemaName(owner.name);
	}
}
