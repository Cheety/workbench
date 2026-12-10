import { SETTING_LEVELS, type SettingLevel } from "@workbench/sdk";
import { z } from "zod";
import { CAMEL_CASE } from "./camel-case.ts";
import type { EffectiveLevel } from "./effective-level.ts";
import { describeThrown, summarize } from "./failure-reason.ts";
import { isRecord } from "./is-record.ts";
import { findJsonSchemaReaderOf, type JsonSchema } from "./json-schema.ts";
import { quote } from "./quote.ts";
import { type Validator, validatorOf } from "./schema-validation.ts";
import {
	findSettingName,
	type SettingName,
	settingNameOf,
} from "./setting-name.ts";

export type JsonValue = z.infer<ReturnType<typeof z.json>>;

/** A setting of an active plugin as the core lists, resolves and stores it. */
export type DeclaredSetting = {
	readonly name: SettingName;
	readonly plugin: string;
	readonly key: string;
	readonly schema: Readonly<Record<string, JsonValue>>;
	readonly levels: readonly SettingLevel[];
	readonly default: JsonValue;
	readonly validate: Validator;
};

/** The settings of the core and the active plugins by their name, `<plugin>.<key>` or `core.<key>`. */
export type DeclaredSettings = ReadonlyMap<SettingName, DeclaredSetting>;

/** Finds a setting of the core or an active plugin by its name, `<plugin>.<key>` or `core.<key>`. */
export type SettingLookup = Pick<DeclaredSettings, "get">;

export const NO_SETTINGS: DeclaredSettings = new Map();

/** The setting the text names, or `undefined` if neither the core nor an active plugin declares one by it. */
export function findSetting(
	settings: SettingLookup,
	text: string,
): DeclaredSetting | undefined {
	const name = findSettingName(text);
	return name === undefined ? undefined : settings.get(name);
}

export function declaredSettingsOf(
	settings: readonly DeclaredSetting[],
): DeclaredSettings {
	return new Map(
		settings
			.toSorted((left, right) => compareNames(left.name, right.name))
			.map((setting) => [setting.name, setting]),
	);
}

function compareNames(left: string, right: string): number {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

const MAX_SETTING_KEY_LENGTH = 64;

export type SettingsRead = {
	readonly value: readonly DeclaredSetting[];
	readonly problems: readonly string[];
};

export async function readSettings(
	plugin: string,
	declared: unknown,
): Promise<SettingsRead> {
	if (declared === undefined) return { value: [], problems: [] };
	if (!Array.isArray(declared))
		return { value: [], problems: ["settings must be a list of settings"] };
	const value: DeclaredSetting[] = [];
	const problems: string[] = [];
	for (const [position, candidate] of declared.entries()) {
		const read = await readSetting(plugin, position, candidate);
		if (!read.valid) {
			problems.push(...read.problems);
			continue;
		}
		if (value.some((setting) => setting.name === read.setting.name)) {
			problems.push(
				`setting ${quote(read.setting.name)} is declared more than once`,
			);
			continue;
		}
		value.push(read.setting);
	}
	return { value, problems };
}

type SettingRead =
	| { readonly valid: true; readonly setting: DeclaredSetting }
	| { readonly valid: false; readonly problems: readonly string[] };

async function readSetting(
	plugin: string,
	position: number,
	candidate: unknown,
): Promise<SettingRead> {
	if (!isRecord(candidate))
		return {
			valid: false,
			problems: [`settings[${position}] must be a setting`],
		};
	const { key, schema, levels, default: fallback } = candidate;
	if (
		typeof key !== "string" ||
		key.length > MAX_SETTING_KEY_LENGTH ||
		!CAMEL_CASE.test(key)
	)
		return {
			valid: false,
			problems: [
				`settings[${position}].key must be a name in camelCase of at most ${MAX_SETTING_KEY_LENGTH} characters, such as "fontSize"`,
			],
		};
	const name = settingNameOf(plugin, key);
	const setting = `setting ${quote(name)}`;
	const problems: string[] = [];
	const validLevels = levelsOf(levels);
	if (validLevels === undefined)
		problems.push(
			`${setting} must list its levels, at least one and each once, out of ${SETTING_LEVELS.map(quote).join(", ")}`,
		);
	const validate = validatorOf(schema);
	const describe = findJsonSchemaReaderOf(schema, "input");
	if (validate === undefined || describe === undefined) {
		problems.push(
			`${setting} must declare its value as a schema that describes itself as JSON Schema`,
		);
		return { valid: false, problems };
	}
	const described = describedSchema(describe);
	if (!described.described) {
		problems.push(
			`${setting} has a schema that cannot be described as JSON Schema (${described.cause})`,
		);
		return { valid: false, problems };
	}
	const json = z.json().safeParse(fallback);
	if (!json.success || !(await validate(json.data)).valid)
		problems.push(
			`${setting} must have a JSON value its schema accepts as default`,
		);
	if (validLevels === undefined || !json.success || problems.length > 0)
		return { valid: false, problems };
	return {
		valid: true,
		setting: {
			name,
			plugin,
			key,
			schema: described.schema,
			levels: validLevels,
			default: json.data,
			validate,
		},
	};
}

const jsonSchemaObject = z.record(z.string(), z.json());

type DescribedSchema =
	| {
			readonly described: true;
			readonly schema: z.infer<typeof jsonSchemaObject>;
	  }
	| { readonly described: false; readonly cause: string };

function describedSchema(describe: () => JsonSchema): DescribedSchema {
	try {
		const schema = jsonSchemaObject.safeParse(describe());
		return schema.success
			? { described: true, schema: schema.data }
			: { described: false, cause: "it is no JSON object" };
	} catch (error) {
		return { described: false, cause: summarize(describeThrown(error)) };
	}
}

function levelsOf(declared: unknown): readonly SettingLevel[] | undefined {
	if (!Array.isArray(declared) || declared.length === 0) return undefined;
	const levels: SettingLevel[] = [];
	for (const candidate of declared) {
		const level = SETTING_LEVELS.find((known) => known === candidate);
		if (level === undefined || levels.includes(level)) return undefined;
		levels.push(level);
	}
	return SETTING_LEVELS.filter((level) => levels.includes(level));
}

export type SettingValue = {
	readonly level: SettingLevel;
	readonly value: JsonValue;
};

export type EffectiveValue = {
	readonly level: EffectiveLevel;
	readonly value: JsonValue;
};

/** `SETTING_LEVELS` runs from instance to user; a later level overrides an earlier one. */
const OVERRIDING_FIRST: readonly SettingLevel[] = SETTING_LEVELS.toReversed();

/**
 * The values of a setting that count: those on a level the setting allows
 * that its schema still accepts, ordered from instance to user.
 */
export async function countingValues(
	setting: DeclaredSetting,
	stored: readonly SettingValue[],
): Promise<readonly SettingValue[]> {
	const counting: SettingValue[] = [];
	for (const level of setting.levels) {
		const found = stored.find((candidate) => candidate.level === level);
		if (found !== undefined && (await setting.validate(found.value)).valid)
			counting.push(found);
	}
	return counting;
}

/**
 * The value that applies: the user's before the workspace's before the
 * instance's before the default. A locked setting takes only the instance
 * value or the default.
 */
export function effectiveValue(
	setting: DeclaredSetting,
	counting: readonly SettingValue[],
	{ isLocked }: { readonly isLocked: boolean },
): EffectiveValue {
	const levels: readonly SettingLevel[] = isLocked
		? ["instance"]
		: OVERRIDING_FIRST;
	for (const level of levels) {
		const found = counting.find((candidate) => candidate.level === level);
		if (found !== undefined) return found;
	}
	return { level: "default", value: setting.default };
}
