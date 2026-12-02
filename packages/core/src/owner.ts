import { isPluginId, PLUGIN_ID_PATTERN } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import {
	CORE_SCHEMA,
	pluginSchemaName,
	type SchemaName,
} from "./schema-name.ts";

export type Owner =
	| { readonly kind: "core" }
	| { readonly kind: "plugin"; readonly name: string };

export const CORE_OWNER: Owner = { kind: "core" };

export const CORE_OWNER_NAME = "core";

/** `core` or a plugin ID: what precedes the dot in the names of operations, rights, events, settings and commands. */
export const OWNER_NAME_PATTERN = `(?:${CORE_OWNER_NAME}|${PLUGIN_ID_PATTERN})`;

export function isOwnerName(value: unknown): value is string {
	return value === CORE_OWNER_NAME || isPluginId(value);
}

export function pluginOwner(name: string): Owner {
	return { kind: "plugin", name };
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
