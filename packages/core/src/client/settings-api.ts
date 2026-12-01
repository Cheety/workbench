import { z } from "zod";
import {
	callOperation,
	type Session,
	UnexpectedResponseError,
} from "./session.ts";
import type { JsonValue } from "./setting-field.ts";

export const SETTING_LEVELS = ["instance", "workspace", "user"] as const;

export type SettingLevel = (typeof SETTING_LEVELS)[number];

const settingLevelSchema = z.enum(SETTING_LEVELS);

const listedSettingSchema = z.object({
	setting: z.string(),
	schema: z.record(z.string(), z.json()),
	levels: z.array(settingLevelSchema),
	default: z.json(),
	values: z.array(z.object({ level: settingLevelSchema, value: z.json() })),
	isLocked: z.boolean(),
	effective: z.object({
		level: z.enum([...SETTING_LEVELS, "default"]),
		value: z.json(),
	}),
});

const listedSettingsSchema = z.object({
	settings: z.array(listedSettingSchema),
});

export type ListedSetting = z.infer<typeof listedSettingSchema>;

/** Where a value of a setting is set or cleared. */
export type SettingTarget =
	| { readonly level: "instance" }
	| { readonly level: "workspace"; readonly workspace: string }
	| { readonly level: "user" };

export type SettingChange =
	| {
			readonly kind: "set";
			readonly target: SettingTarget;
			readonly setting: string;
			readonly value: JsonValue;
	  }
	| {
			readonly kind: "clear";
			readonly target: SettingTarget;
			readonly setting: string;
	  }
	| { readonly kind: "lock"; readonly setting: string }
	| { readonly kind: "unlock"; readonly setting: string };

/**
 * How the instance answered a change: `forbidden` (403) when the caller may
 * not change the level, `locked` (409) when the instance admin locked the
 * setting, `invalid` (422) when the schema or the level refuses the value.
 */
export type SettingChangeAnswer =
	| "changed"
	| "forbidden"
	| "locked"
	| "invalid";

export type InstanceSettings =
	| { readonly kind: "listed"; readonly settings: readonly ListedSetting[] }
	| { readonly kind: "forbidden" };

const ANSWERS_BY_STATUS: ReadonlyMap<number, SettingChangeAnswer> = new Map([
	[403, "forbidden"],
	[409, "locked"],
	[422, "invalid"],
]);

const FORBIDDEN_STATUS = 403;

const SET_OPERATIONS: Readonly<Record<SettingLevel, string>> = {
	instance: "core.setInstanceSetting",
	workspace: "core.setWorkspaceSetting",
	user: "core.setUserSetting",
};

const CLEAR_OPERATIONS: Readonly<Record<SettingLevel, string>> = {
	instance: "core.clearInstanceSetting",
	workspace: "core.clearWorkspaceSetting",
	user: "core.clearUserSetting",
};

function instanceOperationPath(operation: string): string {
	return `/api/operations/${operation}`;
}

function workspaceOperationPath(workspace: string, operation: string): string {
	return `/api/workspaces/${encodeURIComponent(workspace)}/operations/${operation}`;
}

function pathOn(target: SettingTarget, operation: string): string {
	return target.level === "workspace"
		? workspaceOperationPath(target.workspace, operation)
		: instanceOperationPath(operation);
}

function pathOf(change: SettingChange): string {
	switch (change.kind) {
		case "set":
			return pathOn(change.target, SET_OPERATIONS[change.target.level]);
		case "clear":
			return pathOn(change.target, CLEAR_OPERATIONS[change.target.level]);
		case "lock":
			return instanceOperationPath("core.lockSetting");
		case "unlock":
			return instanceOperationPath("core.unlockSetting");
	}
}

function inputOf(change: SettingChange): unknown {
	switch (change.kind) {
		case "set":
			return { setting: change.setting, value: change.value };
		case "clear":
		case "lock":
		case "unlock":
			return { setting: change.setting };
	}
}

/** The settings of the active plugins for the user in the workspace. */
export async function listSettings(
	session: Session,
	workspace: string,
): Promise<readonly ListedSetting[]> {
	const output = await callOperation(
		session,
		workspaceOperationPath(workspace, "core.listSettings"),
		{},
	);
	return listedSettingsSchema.parse(output).settings;
}

/** The settings with their instance values, or `forbidden` for anyone but the instance admin. */
export async function listInstanceSettings(
	session: Session,
): Promise<InstanceSettings> {
	try {
		const output = await callOperation(
			session,
			instanceOperationPath("core.listInstanceSettings"),
			{},
		);
		return {
			kind: "listed",
			settings: listedSettingsSchema.parse(output).settings,
		};
	} catch (error) {
		if (
			error instanceof UnexpectedResponseError &&
			error.status === FORBIDDEN_STATUS
		)
			return { kind: "forbidden" };
		throw error;
	}
}

/** Changes a setting; throws `UnexpectedResponseError` for an answer it cannot name. */
export async function changeSetting(
	session: Session,
	change: SettingChange,
): Promise<SettingChangeAnswer> {
	try {
		await callOperation(session, pathOf(change), inputOf(change));
		return "changed";
	} catch (error) {
		const answer =
			error instanceof UnexpectedResponseError
				? ANSWERS_BY_STATUS.get(error.status)
				: undefined;
		if (answer === undefined) throw error;
		return answer;
	}
}
