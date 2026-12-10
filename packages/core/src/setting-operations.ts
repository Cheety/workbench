import {
	type Actor,
	defineOperation,
	defineOperationErrors,
	defineRight,
	type OperationContext,
	OperationError,
	SETTING_LEVELS,
	type Sql,
	type WorkspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import { type AuditSubject, NO_AUDIT_SUBJECT } from "./audit-subject.ts";
import { EFFECTIVE_LEVELS } from "./effective-level.ts";
import {
	invalidCursorErrors,
	type Keyset,
	type PageRequest,
	pageOf,
} from "./keyset-pages.ts";
import { defineInstanceOperation } from "./operation-registry.ts";
import { quote } from "./quote.ts";
import { type SettingName, settingNameOf } from "./setting-name.ts";
import {
	countingValues,
	type DeclaredSetting,
	type DeclaredSettings,
	effectiveValue,
	findSetting,
	type JsonValue,
	type SettingLookup,
	type SettingValue,
} from "./settings.ts";

const MAX_SETTING_VALUE_BYTES = 64 * 1024;

export const settingRead = defineRight({
	name: "core.setting.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

export const settingConfigure = defineRight({
	name: "core.setting.configure",
	defaultRoles: ["owner"],
});

export const settingAdminister = defineRight({
	name: "core.setting.administer",
	defaultRoles: [],
});

export const settingChoose = defineRight({
	name: "core.setting.choose",
	defaultRoles: [],
});

const settingLevel = z.enum(SETTING_LEVELS);

const settingValue = z.object({ level: settingLevel, value: z.json() });

const listedSetting = z.object({
	setting: z.string(),
	plugin: z.string(),
	key: z.string(),
	schema: z.record(z.string(), z.json()),
	levels: z.array(settingLevel),
	default: z.json(),
	values: z.array(settingValue),
	isLocked: z.boolean(),
	effective: z.object({
		level: z.enum(EFFECTIVE_LEVELS),
		value: z.json(),
	}),
});

export const listedSettings = z.object({
	settings: z.array(listedSetting),
	nextCursor: z.string().nullable(),
});

const MAX_LISTED_SETTINGS = 100;

const MAX_SETTING_CURSOR_LENGTH = 400;

/** A page of the settings; without a limit the first 100, without a cursor from the first. */
const settingPageRequest = z.object({
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_LISTED_SETTINGS)
		.default(MAX_LISTED_SETTINGS),
	cursor: z.string().max(MAX_SETTING_CURSOR_LENGTH).nullable().default(null),
});

const settingsByName: Keyset<string, string> = {
	list: "the settings",
	row: z.string(),
	position: z.string(),
	positionOf: (name) => name,
	encode: (name) => name,
};

async function settingPageOf(
	declared: DeclaredSettings,
	request: PageRequest,
): Promise<{
	readonly settings: readonly DeclaredSetting[];
	readonly nextCursor: string | null;
}> {
	const page = await pageOf(settingsByName, request, async (after, upTo) =>
		[...declared.keys()]
			.filter((name) => after === null || name > after)
			.slice(0, upTo),
	);
	return {
		settings: page.rows.map((name) => getSetting(declared, name)),
		nextCursor: page.nextCursor,
	};
}

const MAX_SETTING_NAME_LENGTH = 200;

const namedSetting = z.object({
	setting: z.string().min(1).max(MAX_SETTING_NAME_LENGTH),
});

const settingWithValue = namedSetting.extend({ value: z.json() });

const changedValue = z.object({
	setting: z.string(),
	level: settingLevel,
	value: z.json(),
	setAt: z.iso.datetime(),
});

const clearedValue = z.object({ setting: z.string(), level: settingLevel });

const lockState = z.object({ setting: z.string(), isLocked: z.boolean() });

const storedValue = z.object({ setting: z.string(), value: z.json() });

const storedLock = z.object({ setting: z.string() });

type StoredValues = {
	readonly instance: readonly z.infer<typeof storedValue>[];
	readonly workspace: readonly z.infer<typeof storedValue>[];
	readonly user: readonly z.infer<typeof storedValue>[];
};

async function lockedSettings(sql: Sql): Promise<ReadonlySet<string>> {
	const rows = z
		.array(storedLock)
		.parse(await sql`SELECT setting FROM core.setting_locks`);
	return new Set(rows.map((row) => row.setting));
}

/** The names as a JSON list, which a statement unpacks into rows. */
function namesJson(settings: readonly DeclaredSetting[]): string {
	return JSON.stringify(settings.map((setting) => setting.name));
}

async function instanceValues(
	sql: Sql,
	settings: readonly DeclaredSetting[],
): Promise<readonly z.infer<typeof storedValue>[]> {
	return z.array(storedValue).parse(
		await sql`
			SELECT setting, value FROM core.instance_setting_values
			WHERE setting IN (SELECT jsonb_array_elements_text(${namesJson(settings)}::text::jsonb))`,
	);
}

async function listSettingsOf(
	page: readonly DeclaredSetting[],
	stored: StoredValues,
	locked: ReadonlySet<string>,
): Promise<readonly z.infer<typeof listedSetting>[]> {
	const settings: z.infer<typeof listedSetting>[] = [];
	for (const setting of page) {
		const values = await countingValues(
			setting,
			SETTING_LEVELS.flatMap((level) =>
				stored[level]
					.filter((row) => row.setting === setting.name)
					.map((row) => ({ level, value: row.value })),
			),
		);
		const isLocked = locked.has(setting.name);
		settings.push({
			setting: setting.name,
			plugin: setting.plugin,
			key: setting.key,
			schema: { ...setting.schema },
			levels: [...setting.levels],
			default: setting.default,
			values: [...values],
			isLocked,
			effective: effectiveValue(setting, values, { isLocked }),
		});
	}
	return settings;
}

function getSetting(declared: DeclaredSettings, name: string): DeclaredSetting {
	const setting = findSetting(declared, name);
	if (setting === undefined)
		throw new OperationError(
			"not_found",
			"setting_not_found",
			`no active plugin and not the core declares the setting ${quote(name)}`,
		);
	return setting;
}

/** The value as the schema of the setting puts it, once the level takes it. */
async function writableValue(
	sql: Sql,
	setting: DeclaredSetting,
	{ level, value }: SettingValue,
): Promise<JsonValue> {
	if (!setting.levels.includes(level))
		throw new OperationError(
			"rejected",
			"setting_level_not_allowed",
			`the setting ${quote(setting.name)} takes no value on the level ${quote(level)}, only on ${setting.levels.join(", ")}`,
		);
	if (level !== "instance" && (await lockedSettings(sql)).has(setting.name))
		throw new OperationError(
			"conflict",
			"setting_locked",
			`the setting ${quote(setting.name)} is locked by the instance admin and takes no value on the level ${quote(level)}`,
		);
	const validation = await setting.validate(value);
	if (!validation.valid)
		throw new OperationError(
			"rejected",
			"invalid_setting_value",
			`the schema of the setting ${quote(setting.name)} rejects the value: ${validation.issues.map((issue) => issue.message).join("; ")}`,
		);
	const parsed = z.json().parse(validation.value);
	if ((await storedBytes(sql, parsed)) > MAX_SETTING_VALUE_BYTES)
		throw new OperationError(
			"rejected",
			"invalid_setting_value",
			`the value of the setting ${quote(setting.name)} takes more than ${MAX_SETTING_VALUE_BYTES} bytes as jsonb text`,
		);
	return parsed;
}

const measuredBytes = z.object({ bytes: z.number() });

/**
 * The size the CHECK of the value columns measures. Postgres writes jsonb with
 * spaces after `:` and `,` and numbers in full, so JSON.stringify can differ.
 */
async function storedBytes(sql: Sql, value: JsonValue): Promise<number> {
	const [measured] = z
		.tuple([measuredBytes])
		.parse(
			await sql`SELECT octet_length(${JSON.stringify(value)}::text::jsonb::text) AS bytes`,
		);
	return measured.bytes;
}

/** Whose value of a setting it is, by the level it is set on. */
type ValueOwner =
	| { readonly level: "instance" }
	| { readonly level: "workspace"; readonly workspace: WorkspaceId }
	| { readonly level: "user"; readonly actor: Actor };

/** Sets the value of the owner, replacing the one it had. */
async function setValue(
	declared: DeclaredSettings,
	ctx: Pick<OperationContext, "sql" | "now">,
	owner: ValueOwner,
	input: z.infer<typeof settingWithValue>,
): Promise<z.infer<typeof changedValue>> {
	const setting = getSetting(declared, input.setting);
	const value = await writableValue(ctx.sql, setting, {
		level: owner.level,
		value: input.value,
	});
	const setAt = ctx.now();
	await upsertValue(ctx.sql, owner, {
		setting: setting.name,
		json: JSON.stringify(value),
		setAt,
	});
	return {
		setting: setting.name,
		level: owner.level,
		value,
		setAt: setAt.toISOString(),
	};
}

type ValueToStore = {
	readonly setting: SettingName;
	readonly json: string;
	readonly setAt: Date;
};

async function upsertValue(
	sql: Sql,
	owner: ValueOwner,
	{ setting, json, setAt }: ValueToStore,
): Promise<void> {
	switch (owner.level) {
		case "instance":
			await sql`
				INSERT INTO core.instance_setting_values (setting, value, set_at)
				VALUES (${setting}, ${json}::text::jsonb, ${setAt})
				ON CONFLICT (setting)
				DO UPDATE SET value = EXCLUDED.value, set_at = EXCLUDED.set_at`;
			return;
		case "workspace":
			await sql`
				INSERT INTO core.workspace_setting_values (workspace_id, setting, value, set_at)
				VALUES (${owner.workspace}, ${setting}, ${json}::text::jsonb, ${setAt})
				ON CONFLICT (workspace_id, setting)
				DO UPDATE SET value = EXCLUDED.value, set_at = EXCLUDED.set_at`;
			return;
		case "user":
			await sql`
				INSERT INTO core.user_setting_values (actor_kind, actor_id, setting, value, set_at)
				VALUES (${owner.actor.kind}, ${owner.actor.id}, ${setting}, ${json}::text::jsonb, ${setAt})
				ON CONFLICT (actor_kind, actor_id, setting)
				DO UPDATE SET value = EXCLUDED.value, set_at = EXCLUDED.set_at`;
			return;
	}
}

async function userValues(
	sql: Sql,
	actor: Actor,
	settings: readonly DeclaredSetting[],
): Promise<readonly z.infer<typeof storedValue>[]> {
	return z.array(storedValue).parse(
		await sql`
			SELECT setting, value FROM core.user_setting_values
			WHERE actor_kind = ${actor.kind} AND actor_id = ${actor.id}
				AND setting IN (SELECT jsonb_array_elements_text(${namesJson(settings)}::text::jsonb))`,
	);
}

export class UndeclaredSettingError extends Error {
	constructor(setting: SettingName) {
		super(
			`the plugin does not declare the setting ${quote(setting)}; a plugin reads only the settings it declares`,
		);
		this.name = "UndeclaredSettingError";
	}
}

export class RejectedEffectiveValueError extends Error {
	constructor(setting: SettingName) {
		super(
			`the schema of the setting ${quote(setting)} rejects its effective value, although the core accepted it`,
		);
		this.name = "RejectedEffectiveValueError";
	}
}

const leveledValue = z.object({ level: settingLevel, value: z.json() });

/** Whom a plugin reads the value of its setting for. */
export type SettingReader = {
	readonly sql: Sql;
	readonly plugin: string;
	readonly workspace: WorkspaceId;
	readonly actor: Actor;
};

/**
 * Reads the value of a setting of the plugin that applies to the actor in the
 * workspace. Throws UndeclaredSettingError if the plugin does not declare it.
 */
export function settingReaderOf(
	settings: SettingLookup,
	{ sql, plugin, workspace, actor }: SettingReader,
): OperationContext["readSetting"] {
	return async (definition) => {
		const name = settingNameOf(plugin, definition.key);
		const setting = settings.get(name);
		if (setting === undefined) throw new UndeclaredSettingError(name);
		const stored = z.array(leveledValue).parse(
			await sql`
				SELECT 'instance' AS level, value FROM core.instance_setting_values
				WHERE setting = ${name}
				UNION ALL
				SELECT 'workspace' AS level, value FROM core.workspace_setting_values
				WHERE workspace_id = ${workspace} AND setting = ${name}
				UNION ALL
				SELECT 'user' AS level, value FROM core.user_setting_values
				WHERE actor_kind = ${actor.kind} AND actor_id = ${actor.id}
					AND setting = ${name}`,
		);
		const locks = await sql`
			SELECT setting FROM core.setting_locks WHERE setting = ${name}`;
		const effective = effectiveValue(
			setting,
			await countingValues(setting, stored),
			{ isLocked: locks.length > 0 },
		);
		const parsed = await definition.schema["~standard"].validate(
			effective.value,
		);
		if (parsed.issues !== undefined)
			throw new RejectedEffectiveValueError(name);
		return parsed.value;
	};
}

const changedSetting = z.object({ setting: z.string() });

/**
 * The subject of the audit entry of a change: the setting, never its value,
 * which may say something personal about the actor and takes up to 64 KiB.
 */
export function settingAuditSubject(output: unknown): AuditSubject {
	return { ...NO_AUDIT_SUBJECT, setting: changedSetting.parse(output).setting };
}

const settingNotFoundErrors = defineOperationErrors({
	setting_not_found: {
		kind: "not_found",
		description: "no active plugin and not the core declares the setting",
	},
});

const setInstanceSettingErrors = defineOperationErrors({
	...settingNotFoundErrors,
	setting_level_not_allowed: {
		kind: "rejected",
		description: "the setting takes no value on this level",
	},
	invalid_setting_value: {
		kind: "rejected",
		description:
			"the schema of the setting rejects the value, or it exceeds the size limit",
	},
});

const setLockableSettingErrors = defineOperationErrors({
	...setInstanceSettingErrors,
	setting_locked: {
		kind: "conflict",
		description:
			"the setting is locked by the instance admin and takes no value on this level",
	},
});

/** The operations on the settings that the active plugins declare. */
export function settingOperationsOf(declared: DeclaredSettings) {
	const listSettings = defineOperation({
		name: "listSettings",
		kind: "query",
		target: "workspace",
		right: settingRead.name,
		input: settingPageRequest,
		output: listedSettings,
		errors: invalidCursorErrors,
		execute: async (request, ctx) => {
			const page = await settingPageOf(declared, request);
			return {
				settings: await listSettingsOf(
					page.settings,
					{
						instance: await instanceValues(ctx.sql, page.settings),
						workspace: z.array(storedValue).parse(
							await ctx.sql`
								SELECT setting, value FROM core.workspace_setting_values
								WHERE workspace_id = ${ctx.workspace}
									AND setting IN (SELECT jsonb_array_elements_text(${namesJson(page.settings)}::text::jsonb))`,
						),
						user: await userValues(ctx.sql, ctx.actor, page.settings),
					},
					await lockedSettings(ctx.sql),
				),
				nextCursor: page.nextCursor,
			};
		},
	});

	const setWorkspaceSetting = defineOperation({
		name: "setWorkspaceSetting",
		kind: "mutation",
		target: "workspace",
		right: settingConfigure.name,
		input: settingWithValue,
		output: changedValue,
		errors: setLockableSettingErrors,
		execute: (input, ctx) =>
			setValue(
				declared,
				ctx,
				{ level: "workspace", workspace: ctx.workspace },
				input,
			),
	});

	const clearWorkspaceSetting = defineOperation({
		name: "clearWorkspaceSetting",
		kind: "mutation",
		target: "workspace",
		right: settingConfigure.name,
		input: namedSetting,
		output: clearedValue,
		errors: settingNotFoundErrors,
		execute: async (input, ctx) => {
			const setting = getSetting(declared, input.setting);
			await ctx.sql`
				DELETE FROM core.workspace_setting_values
				WHERE workspace_id = ${ctx.workspace} AND setting = ${setting.name}`;
			return { setting: setting.name, level: "workspace" as const };
		},
	});

	const listInstanceSettings = defineInstanceOperation({
		name: "listInstanceSettings",
		kind: "query",
		right: settingAdminister.name,
		input: settingPageRequest,
		output: listedSettings,
		errors: invalidCursorErrors,
		execute: async (request, ctx) => {
			const page = await settingPageOf(declared, request);
			return {
				settings: await listSettingsOf(
					page.settings,
					{
						instance: await instanceValues(ctx.sql, page.settings),
						workspace: [],
						user: [],
					},
					await lockedSettings(ctx.sql),
				),
				nextCursor: page.nextCursor,
			};
		},
	});

	const independentOfWorkspaces: DeclaredSettings = new Map(
		[...declared].filter(
			([, setting]) => !setting.levels.includes("workspace"),
		),
	);

	/**
	 * The settings that take no value on the level workspace, with the values
	 * of the instance and of the caller: what applies to the caller in every
	 * workspace and outside of any.
	 */
	const listPersonalSettings = defineInstanceOperation({
		name: "listPersonalSettings",
		kind: "query",
		right: settingChoose.name,
		input: settingPageRequest,
		output: listedSettings,
		errors: invalidCursorErrors,
		execute: async (request, ctx) => {
			const page = await settingPageOf(independentOfWorkspaces, request);
			return {
				settings: await listSettingsOf(
					page.settings,
					{
						instance: await instanceValues(ctx.sql, page.settings),
						workspace: [],
						user: await userValues(ctx.sql, ctx.actor, page.settings),
					},
					await lockedSettings(ctx.sql),
				),
				nextCursor: page.nextCursor,
			};
		},
	});

	const setInstanceSetting = defineInstanceOperation({
		name: "setInstanceSetting",
		kind: "mutation",
		right: settingAdminister.name,
		input: settingWithValue,
		output: changedValue,
		errors: setInstanceSettingErrors,
		execute: (input, ctx) =>
			setValue(declared, ctx, { level: "instance" }, input),
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	const clearInstanceSetting = defineInstanceOperation({
		name: "clearInstanceSetting",
		kind: "mutation",
		right: settingAdminister.name,
		input: namedSetting,
		output: clearedValue,
		errors: settingNotFoundErrors,
		execute: async (input, ctx) => {
			const setting = getSetting(declared, input.setting);
			await ctx.sql`
				DELETE FROM core.instance_setting_values WHERE setting = ${setting.name}`;
			return { setting: setting.name, level: "instance" as const };
		},
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	const lockSetting = defineInstanceOperation({
		name: "lockSetting",
		kind: "mutation",
		right: settingAdminister.name,
		input: namedSetting,
		output: lockState,
		errors: settingNotFoundErrors,
		execute: async (input, ctx) => {
			const setting = getSetting(declared, input.setting);
			await ctx.sql`
				INSERT INTO core.setting_locks (setting, locked_at)
				VALUES (${setting.name}, ${ctx.now()})
				ON CONFLICT (setting) DO NOTHING`;
			return { setting: setting.name, isLocked: true };
		},
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	const unlockSetting = defineInstanceOperation({
		name: "unlockSetting",
		kind: "mutation",
		right: settingAdminister.name,
		input: namedSetting,
		output: lockState,
		errors: settingNotFoundErrors,
		execute: async (input, ctx) => {
			const setting = getSetting(declared, input.setting);
			await ctx.sql`
				DELETE FROM core.setting_locks WHERE setting = ${setting.name}`;
			return { setting: setting.name, isLocked: false };
		},
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	const setUserSetting = defineInstanceOperation({
		name: "setUserSetting",
		kind: "mutation",
		right: settingChoose.name,
		input: settingWithValue,
		output: changedValue,
		errors: setLockableSettingErrors,
		execute: (input, ctx) =>
			setValue(declared, ctx, { level: "user", actor: ctx.actor }, input),
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	const clearUserSetting = defineInstanceOperation({
		name: "clearUserSetting",
		kind: "mutation",
		right: settingChoose.name,
		input: namedSetting,
		output: clearedValue,
		errors: settingNotFoundErrors,
		execute: async (input, ctx) => {
			const setting = getSetting(declared, input.setting);
			await ctx.sql`
				DELETE FROM core.user_setting_values
				WHERE actor_kind = ${ctx.actor.kind} AND actor_id = ${ctx.actor.id}
					AND setting = ${setting.name}`;
			return { setting: setting.name, level: "user" as const };
		},
		auditSubject: (_input, output) => settingAuditSubject(output),
	});

	return {
		listSettings,
		setWorkspaceSetting,
		clearWorkspaceSetting,
		listInstanceSettings,
		listPersonalSettings,
		setInstanceSetting,
		clearInstanceSetting,
		lockSetting,
		unlockSetting,
		setUserSetting,
		clearUserSetting,
	};
}
