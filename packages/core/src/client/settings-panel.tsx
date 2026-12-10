import type { SettingLevel } from "@workbench/sdk";
import { Button, Input, Label, useMessages } from "@workbench/ui";
import {
	createContext,
	type FormEvent,
	type ReactNode,
	useContext,
	useId,
} from "react";
import type { SettingLabels, SettingLabelsByName } from "./client-plugins.ts";
import { SHELL_MESSAGES } from "./messages.ts";
import {
	type JsonValue,
	type SettingField,
	settingFieldOf,
	VALUE_FIELD,
	valueIn,
} from "./setting-field.ts";
import type { ListedSetting } from "./settings-api.ts";
import type {
	InstanceSettingsState,
	ListedSettingsState,
	SettingsOutcome,
	SettingsState,
} from "./settings-editor.ts";

export type SettingsPanelProps = {
	readonly state: SettingsState;
	readonly labels: SettingLabelsByName;
	readonly onSet: (
		level: SettingLevel,
		setting: string,
		value: JsonValue | undefined,
	) => void;
	readonly onClear: (level: SettingLevel, setting: string) => void;
	readonly onLock: (setting: string) => void;
	readonly onUnlock: (setting: string) => void;
	readonly onShowInstance: () => void;
};

type ShellMessages = (typeof SHELL_MESSAGES)["en"];

type Changes = Pick<SettingsPanelProps, "onSet" | "onClear">;

/** The levels a workspace member changes in the workspace, highest first. */
const MEMBER_LEVELS = [
	"workspace",
	"user",
] as const satisfies readonly SettingLevel[];

const VALUE_LABELS: Readonly<Record<SettingLevel, keyof ShellMessages>> = {
	instance: "instanceValue",
	workspace: "workspaceValue",
	user: "userValue",
};

const SAVE_LABELS: Readonly<Record<SettingLevel, keyof ShellMessages>> = {
	instance: "saveInstanceValue",
	workspace: "saveWorkspaceValue",
	user: "saveUserValue",
};

const CLEAR_LABELS: Readonly<Record<SettingLevel, keyof ShellMessages>> = {
	instance: "clearInstanceValue",
	workspace: "clearWorkspaceValue",
	user: "clearUserValue",
};

const EFFECTIVE_LABELS: Readonly<
	Record<ListedSetting["effective"]["level"], keyof ShellMessages>
> = {
	instance: "effectiveFromInstance",
	workspace: "effectiveFromWorkspace",
	user: "effectiveFromUser",
	default: "effectiveFromDefault",
};

const FORBIDDEN_LABELS: Readonly<Record<SettingLevel, keyof ShellMessages>> = {
	instance: "instanceSettingsForbidden",
	workspace: "workspaceSettingsForbidden",
	user: "userSettingsForbidden",
};

const NO_LABELS: SettingLabels = { label: null, choices: [] };

const LabelsContext = createContext<SettingLabelsByName>(new Map());

/** The labels the plugin of the setting gives it, or none. */
function useLabelsOf(setting: ListedSetting): SettingLabels {
	return useContext(LabelsContext).get(setting.setting) ?? NO_LABELS;
}

function shownValue(value: JsonValue): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** The value as its plugin labels it among the choices, else as JSON. */
function labeledValue(labels: SettingLabels, value: JsonValue): string {
	return (
		labels.choices.find((choice) => Object.is(choice.value, value))?.label ??
		shownValue(value)
	);
}

function valueAt(
	setting: ListedSetting,
	level: SettingLevel,
): { readonly value: JsonValue } | null {
	const found = setting.values.find((value) => value.level === level);
	return found === undefined ? null : { value: found.value };
}

function textOf(schema: ListedSetting["schema"], key: string): string | null {
	const text = schema[key];
	return typeof text === "string" ? text : null;
}

function outcomeText(
	messages: ShellMessages,
	outcome: SettingsOutcome | null,
): string {
	if (outcome === null) return "";
	switch (outcome.kind) {
		case "changing":
			return messages.settingChanging;
		case "changed":
			return messages.settingChanged;
		case "forbidden":
			return messages[FORBIDDEN_LABELS[outcome.level]];
		case "locked":
			return messages.settingLockedRefused;
		case "invalid":
			return messages.settingValueInvalid;
		case "failed":
			return messages.settingChangeFailed;
	}
}

export function SettingsPanel({
	state,
	labels,
	onSet,
	onClear,
	onLock,
	onUnlock,
	onShowInstance,
}: SettingsPanelProps) {
	const messages = useMessages(SHELL_MESSAGES);
	const isChanging = state.outcome?.kind === "changing";
	const changes = { onSet, onClear };
	return (
		<LabelsContext value={labels}>
			<div className="grid gap-4">
				<WorkspaceSettings
					workspace={state.workspace}
					isChanging={isChanging}
					changes={changes}
				/>
				<PersonalSettings
					personal={state.personal}
					isChanging={isChanging}
					changes={changes}
				/>
				<InstanceSettings
					instance={state.instance}
					isChanging={isChanging}
					changes={changes}
					onLock={onLock}
					onUnlock={onUnlock}
					onShowInstance={onShowInstance}
				/>
				<p role="status">{outcomeText(messages, state.outcome)}</p>
			</div>
		</LabelsContext>
	);
}

function WorkspaceSettings({
	workspace,
	isChanging,
	changes,
}: {
	readonly workspace: ListedSettingsState;
	readonly isChanging: boolean;
	readonly changes: Changes;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	return (
		<section aria-labelledby={headingId} className="grid gap-2">
			<h3 id={headingId} className="font-semibold">
				{messages.workspaceSettings}
			</h3>
			<SettingList
				listed={workspace}
				render={(setting) => (
					<MemberSetting
						setting={setting}
						isChanging={isChanging}
						changes={changes}
					/>
				)}
			/>
		</section>
	);
}

function PersonalSettings({
	personal,
	isChanging,
	changes,
}: {
	readonly personal: ListedSettingsState;
	readonly isChanging: boolean;
	readonly changes: Changes;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	if (personal.kind === "none") return null;
	return (
		<section aria-labelledby={headingId} className="grid gap-2">
			<h3 id={headingId} className="font-semibold">
				{messages.personalSettings}
			</h3>
			<SettingList
				listed={personal}
				render={(setting) => (
					<MemberSetting
						setting={setting}
						isChanging={isChanging}
						changes={changes}
					/>
				)}
			/>
		</section>
	);
}

function SettingList({
	listed,
	render,
}: {
	readonly listed: ListedSettingsState;
	readonly render: (setting: ListedSetting) => ReactNode;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	switch (listed.kind) {
		case "none":
			return <p>{messages.noWorkspaceSettings}</p>;
		case "loading":
			return <p>{messages.settingsLoading}</p>;
		case "failed":
			return <p>{messages.settingsLoadFailed}</p>;
		case "shown":
			return (
				<ul className="grid gap-3">
					{listed.settings.map((setting) => (
						<li key={setting.setting}>{render(setting)}</li>
					))}
				</ul>
			);
	}
}

function SettingHeading({ setting }: { readonly setting: ListedSetting }) {
	const { label } = useLabelsOf(setting);
	const description = textOf(setting.schema, "description");
	return (
		<>
			<legend className="font-medium">
				{label ?? textOf(setting.schema, "title") ?? setting.setting}
			</legend>
			{description === null ? null : (
				<p className="text-muted-foreground">{description}</p>
			)}
		</>
	);
}

function MemberSetting({
	setting,
	isChanging,
	changes,
}: {
	readonly setting: ListedSetting;
	readonly isChanging: boolean;
	readonly changes: Changes;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const labels = useLabelsOf(setting);
	const field = settingFieldOf(setting.schema);
	return (
		<fieldset className="grid gap-2 rounded-md border p-3">
			<SettingHeading setting={setting} />
			<p>
				{messages[EFFECTIVE_LABELS[setting.effective.level]].replace(
					"{value}",
					() => labeledValue(labels, setting.effective.value),
				)}
			</p>
			{setting.isLocked ? <p>{messages.settingLockedByAdmin}</p> : null}
			{field.kind === "unsupported" ? (
				<p>{messages.unsupportedSetting}</p>
			) : (
				MEMBER_LEVELS.filter((level) => setting.levels.includes(level)).map(
					(level) => (
						<LevelValue
							key={level}
							level={level}
							setting={setting}
							field={field}
							isDisabled={isChanging || setting.isLocked}
							changes={changes}
						/>
					),
				)
			)}
		</fieldset>
	);
}

function InstanceSettings({
	instance,
	isChanging,
	changes,
	onLock,
	onUnlock,
	onShowInstance,
}: {
	readonly instance: InstanceSettingsState;
	readonly isChanging: boolean;
	readonly changes: Changes;
	readonly onLock: (setting: string) => void;
	readonly onUnlock: (setting: string) => void;
	readonly onShowInstance: () => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const headingId = useId();
	switch (instance.kind) {
		case "hidden":
			return (
				<Button variant="outline" onClick={onShowInstance}>
					{messages.manageInstanceSettings}
				</Button>
			);
		case "forbidden":
			return <p>{messages.instanceSettingsForbidden}</p>;
		case "loading":
		case "failed":
		case "shown":
			return (
				<section aria-labelledby={headingId} className="grid gap-2">
					<h3 id={headingId} className="font-semibold">
						{messages.instanceSettings}
					</h3>
					<SettingList
						listed={instance}
						render={(setting) => (
							<InstanceSetting
								setting={setting}
								isChanging={isChanging}
								changes={changes}
								onLock={onLock}
								onUnlock={onUnlock}
							/>
						)}
					/>
				</section>
			);
	}
}

function InstanceSetting({
	setting,
	isChanging,
	changes,
	onLock,
	onUnlock,
}: {
	readonly setting: ListedSetting;
	readonly isChanging: boolean;
	readonly changes: Changes;
	readonly onLock: (setting: string) => void;
	readonly onUnlock: (setting: string) => void;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const field = settingFieldOf(setting.schema);
	return (
		<fieldset
			disabled={isChanging}
			className="grid gap-2 rounded-md border p-3"
		>
			<SettingHeading setting={setting} />
			<p>{setting.isLocked ? messages.isLocked : messages.isNotLocked}</p>
			{!setting.levels.includes("instance") ? (
				<p>{messages.noInstanceLevel}</p>
			) : field.kind === "unsupported" ? (
				<p>{messages.unsupportedSetting}</p>
			) : (
				<LevelValue
					level="instance"
					setting={setting}
					field={field}
					isDisabled={isChanging}
					changes={changes}
				/>
			)}
			<div>
				{setting.isLocked ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => onUnlock(setting.setting)}
					>
						{messages.unlockSetting}
					</Button>
				) : (
					<Button
						variant="outline"
						size="sm"
						onClick={() => onLock(setting.setting)}
					>
						{messages.lockSetting}
					</Button>
				)}
			</div>
		</fieldset>
	);
}

function LevelValue({
	level,
	setting,
	field,
	isDisabled,
	changes,
}: {
	readonly level: SettingLevel;
	readonly setting: ListedSetting;
	readonly field: SettingField;
	readonly isDisabled: boolean;
	readonly changes: Changes;
}) {
	const messages = useMessages(SHELL_MESSAGES);
	const labels = useLabelsOf(setting);
	const fieldId = useId();
	const atLevel = valueAt(setting, level);
	const shown = atLevel?.value ?? setting.effective.value;
	const save = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		changes.onSet(
			level,
			setting.setting,
			valueIn(field, new FormData(event.currentTarget)),
		);
	};
	return (
		<form onSubmit={save}>
			<fieldset
				disabled={isDisabled}
				className="flex flex-wrap items-center gap-2"
			>
				<Label htmlFor={fieldId}>{messages[VALUE_LABELS[level]]}</Label>
				<FieldControl
					key={JSON.stringify(shown)}
					id={fieldId}
					field={field}
					value={shown}
					labels={labels}
				/>
				<Button type="submit" variant="outline" size="sm">
					{messages[SAVE_LABELS[level]]}
				</Button>
				{atLevel === null ? null : (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => changes.onClear(level, setting.setting)}
					>
						{messages[CLEAR_LABELS[level]]}
					</Button>
				)}
			</fieldset>
		</form>
	);
}

function FieldControl({
	id,
	field,
	value,
	labels,
}: {
	readonly id: string;
	readonly field: SettingField;
	readonly value: JsonValue;
	readonly labels: SettingLabels;
}) {
	switch (field.kind) {
		case "choice":
			return (
				<select
					id={id}
					name={VALUE_FIELD}
					defaultValue={String(
						Math.max(
							field.choices.findIndex((choice) => Object.is(choice, value)),
							0,
						),
					)}
					className="h-8 rounded-md border border-input bg-background px-2"
				>
					{field.choices.map((choice, index) => (
						<option key={JSON.stringify(choice)} value={String(index)}>
							{labeledValue(labels, choice)}
						</option>
					))}
				</select>
			);
		case "switch":
			return (
				<input
					id={id}
					name={VALUE_FIELD}
					type="checkbox"
					defaultChecked={value === true}
					className="size-4"
				/>
			);
		case "number":
			return (
				<Input
					id={id}
					name={VALUE_FIELD}
					type="number"
					required
					min={field.minimum ?? undefined}
					max={field.maximum ?? undefined}
					step={field.isInteger ? 1 : "any"}
					defaultValue={typeof value === "number" ? value : undefined}
					className="h-8 w-32"
				/>
			);
		case "text":
			return (
				<Input
					id={id}
					name={VALUE_FIELD}
					type="text"
					minLength={field.minLength ?? undefined}
					maxLength={field.maxLength ?? undefined}
					defaultValue={typeof value === "string" ? value : ""}
					className="h-8 w-64"
				/>
			);
		case "json":
			return (
				<textarea
					id={id}
					name={VALUE_FIELD}
					spellCheck={false}
					defaultValue={JSON.stringify(value, null, 2)}
					className="min-h-24 w-full rounded-md border border-input bg-background p-2 font-mono"
				/>
			);
		case "unsupported":
			return null;
	}
}
