import type { SettingLevel } from "@workbench/sdk";
import type { Loadable } from "./loadable.ts";
import { reportDefect } from "./session.ts";
import type { JsonValue } from "./setting-field.ts";
import type {
	InstanceSettings,
	ListedSetting,
	SettingChange,
	SettingChangeAnswer,
	SettingTarget,
} from "./settings-api.ts";

export type SettingsApi = {
	listSettings(workspace: string): Promise<readonly ListedSetting[]>;
	listPersonalSettings(): Promise<readonly ListedSetting[]>;
	listInstanceSettings(): Promise<InstanceSettings>;
	changeSetting(change: SettingChange): Promise<SettingChangeAnswer>;
};

/** A list of settings the dialog asks for, or `none` while it does not ask. */
export type ListedSettingsState =
	| { readonly kind: "none" }
	| { readonly kind: "loading" }
	| { readonly kind: "shown"; readonly settings: readonly ListedSetting[] }
	| { readonly kind: "failed" };

export type InstanceSettingsState =
	| { readonly kind: "hidden" }
	| { readonly kind: "loading" }
	| { readonly kind: "shown"; readonly settings: readonly ListedSetting[] }
	| { readonly kind: "forbidden" }
	| { readonly kind: "failed" };

/** How the last change of a setting ended, or that it is still in flight. */
export type SettingsOutcome =
	| { readonly kind: "changing" }
	| { readonly kind: "changed" }
	| { readonly kind: "forbidden"; readonly level: SettingLevel }
	| { readonly kind: "locked" }
	| { readonly kind: "invalid" }
	| { readonly kind: "failed" };

/**
 * In a workspace the dialog lists the settings of the user there; without
 * one, the personal settings, which apply in every workspace and outside any.
 */
export type SettingsState = {
	readonly workspace: ListedSettingsState;
	readonly personal: ListedSettingsState;
	readonly instance: InstanceSettingsState;
	readonly outcome: SettingsOutcome | null;
};

/** The settings before the user first opens them. */
const UNOPENED_SETTINGS: SettingsState = {
	workspace: { kind: "none" },
	personal: { kind: "none" },
	instance: { kind: "hidden" },
	outcome: null,
};

type Options = {
	readonly api: SettingsApi;
	/**
	 * The personal settings the shell holds for everything that shows them;
	 * the editor says that they changed after each change of a setting.
	 */
	readonly personalSettings: Loadable<readonly ListedSetting[]>;
	/** Receives any failure but a refused call, such as an answer of the wrong form. */
	readonly reportError: (error: unknown) => void;
};

/**
 * The settings the shell shows: in a workspace the settings of the user there,
 * without one the personal settings, and, once asked for, the instance values
 * and locks of the instance admin.
 * Sends one change at a time and lists the settings again after each.
 * React reads it through `useSyncExternalStore(subscribe, getSnapshot)`.
 */
export class SettingsEditor {
	readonly #api: SettingsApi;
	readonly #personalSettings: Loadable<readonly ListedSetting[]>;
	readonly #subscribers = new Set<{ readonly onChange: () => void }>();
	readonly #reportError: (error: unknown) => void;
	#workspace: string | null = null;
	#generation = 0;
	#state: SettingsState = UNOPENED_SETTINGS;

	constructor({ api, personalSettings, reportError }: Options) {
		this.#api = api;
		this.#personalSettings = personalSettings;
		this.#reportError = reportError;
	}

	/** Calls `onChange` after each change of the state, until the returned function is called. */
	readonly subscribe = (onChange: () => void): (() => void) => {
		const subscriber = { onChange };
		this.#subscribers.add(subscriber);
		return () => {
			this.#subscribers.delete(subscriber);
		};
	};

	/** The settings shown: the same object until they change. */
	readonly getSnapshot = (): SettingsState => this.#state;

	open(workspace: string | null): void {
		this.#workspace = workspace;
		this.#generation++;
		this.#update(UNOPENED_SETTINGS);
		void this.#listOwnSettings();
	}

	showInstance(): void {
		void this.#listInstanceSettings();
	}

	set(
		level: SettingLevel,
		setting: string,
		value: JsonValue | undefined,
	): void {
		if (value === undefined) {
			if (!this.#isChanging()) this.#update({ outcome: { kind: "invalid" } });
			return;
		}
		void this.#change(
			{ kind: "set", target: this.#targetOf(level), setting, value },
			level,
		);
	}

	clear(level: SettingLevel, setting: string): void {
		void this.#change(
			{ kind: "clear", target: this.#targetOf(level), setting },
			level,
		);
	}

	lock(setting: string): void {
		void this.#change({ kind: "lock", setting }, "instance");
	}

	unlock(setting: string): void {
		void this.#change({ kind: "unlock", setting }, "instance");
	}

	#targetOf(level: SettingLevel): SettingTarget {
		switch (level) {
			case "instance":
			case "user":
				return { level };
			case "workspace":
				if (this.#workspace === null) throw new NoWorkspaceOpenError();
				return { level, workspace: this.#workspace };
		}
	}

	#isChanging(): boolean {
		return this.#state.outcome?.kind === "changing";
	}

	async #change(change: SettingChange, level: SettingLevel): Promise<void> {
		if (this.#isChanging()) return;
		const generation = this.#generation;
		this.#update({ outcome: { kind: "changing" } });
		const outcome = await this.#outcomeOf(change, level);
		if (generation !== this.#generation) return;
		if (outcome.kind === "changed") {
			await this.#personalSettings.invalidate();
			await Promise.all([
				this.#listOwnSettings(),
				this.#state.instance.kind === "shown"
					? this.#listInstanceSettings()
					: undefined,
			]);
		}
		if (generation === this.#generation) this.#update({ outcome });
	}

	async #outcomeOf(
		change: SettingChange,
		level: SettingLevel,
	): Promise<SettingsOutcome> {
		try {
			const answer = await this.#api.changeSetting(change);
			switch (answer) {
				case "changed":
				case "locked":
				case "invalid":
					return { kind: answer };
				case "forbidden":
					return { kind: "forbidden", level };
			}
		} catch (error) {
			reportDefect(error, this.#reportError);
			return { kind: "failed" };
		}
	}

	/** Lists the settings of the workspace open, or without one the personal settings. */
	async #listOwnSettings(): Promise<void> {
		const workspace = this.#workspace;
		if (workspace === null)
			await this.#list("personal", () => this.#api.listPersonalSettings());
		else await this.#list("workspace", () => this.#api.listSettings(workspace));
	}

	async #list(
		part: OwnSettings,
		listSettings: () => Promise<readonly ListedSetting[]>,
	): Promise<void> {
		const generation = this.#generation;
		if (this.#state[part].kind !== "shown")
			this.#update(listedAs(part, { kind: "loading" }));
		let listed: ListedSettingsState;
		try {
			listed = { kind: "shown", settings: await listSettings() };
		} catch (error) {
			reportDefect(error, this.#reportError);
			listed = { kind: "failed" };
		}
		if (generation === this.#generation) this.#update(listedAs(part, listed));
	}

	async #listInstanceSettings(): Promise<void> {
		const generation = this.#generation;
		if (this.#state.instance.kind !== "shown")
			this.#update({ instance: { kind: "loading" } });
		let listed: InstanceSettingsState;
		try {
			const answer = await this.#api.listInstanceSettings();
			listed =
				answer.kind === "listed"
					? { kind: "shown", settings: answer.settings }
					: answer;
		} catch (error) {
			reportDefect(error, this.#reportError);
			listed = { kind: "failed" };
		}
		if (generation === this.#generation) this.#update({ instance: listed });
	}

	#update(changed: Partial<SettingsState>): void {
		this.#state = { ...this.#state, ...changed };
		for (const { onChange } of [...this.#subscribers]) onChange();
	}
}

/** Which list of the settings the user changes the dialog shows. */
type OwnSettings = "workspace" | "personal";

function listedAs(
	part: OwnSettings,
	listed: ListedSettingsState,
): Partial<SettingsState> {
	switch (part) {
		case "workspace":
			return { workspace: listed };
		case "personal":
			return { personal: listed };
	}
}

/** A value of the workspace was asked for while the settings show no workspace. */
export class NoWorkspaceOpenError extends Error {
	constructor() {
		super("the settings show no workspace to change a value in");
		this.name = "NoWorkspaceOpenError";
	}
}
