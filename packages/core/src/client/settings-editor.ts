import type { SettingLevel } from "@workbench/sdk";
import { UnexpectedResponseError } from "./session.ts";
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
	listInstanceSettings(): Promise<InstanceSettings>;
	changeSetting(change: SettingChange): Promise<SettingChangeAnswer>;
};

export type WorkspaceSettingsState =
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

export type SettingsState = {
	readonly workspace: WorkspaceSettingsState;
	readonly instance: InstanceSettingsState;
	readonly outcome: SettingsOutcome | null;
};

/** The settings before the user first opens them. */
export const UNOPENED_SETTINGS: SettingsState = {
	workspace: { kind: "none" },
	instance: { kind: "hidden" },
	outcome: null,
};

type Options = {
	readonly api: SettingsApi;
	readonly onChange: (state: SettingsState) => void;
	/** Receives any failure but a refused call, such as an answer of the wrong form. */
	readonly reportError: (error: unknown) => void;
};

/**
 * The settings the shell shows in a workspace: the settings of the user there
 * and, once asked for, the instance values and locks of the instance admin.
 * Sends one change at a time and lists the settings again after each.
 */
export class SettingsEditor {
	readonly #api: SettingsApi;
	readonly #onChange: (state: SettingsState) => void;
	readonly #reportError: (error: unknown) => void;
	#workspace: string | null = null;
	#generation = 0;
	#state: SettingsState = UNOPENED_SETTINGS;

	constructor({ api, onChange, reportError }: Options) {
		this.#api = api;
		this.#onChange = onChange;
		this.#reportError = reportError;
	}

	open(workspace: string | null): void {
		this.#workspace = workspace;
		this.#generation++;
		this.#update(UNOPENED_SETTINGS);
		void this.#listWorkspaceSettings();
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
		if (outcome.kind === "changed")
			await Promise.all([
				this.#listWorkspaceSettings(),
				this.#state.instance.kind === "shown"
					? this.#listInstanceSettings()
					: undefined,
			]);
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
			this.#reportDefect(error);
			return { kind: "failed" };
		}
	}

	async #listWorkspaceSettings(): Promise<void> {
		const workspace = this.#workspace;
		if (workspace === null) return;
		const generation = this.#generation;
		if (this.#state.workspace.kind !== "shown")
			this.#update({ workspace: { kind: "loading" } });
		let listed: WorkspaceSettingsState;
		try {
			listed = {
				kind: "shown",
				settings: await this.#api.listSettings(workspace),
			};
		} catch (error) {
			this.#reportDefect(error);
			listed = { kind: "failed" };
		}
		if (generation === this.#generation) this.#update({ workspace: listed });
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
			this.#reportDefect(error);
			listed = { kind: "failed" };
		}
		if (generation === this.#generation) this.#update({ instance: listed });
	}

	/**
	 * The settings show every failure as `failed`; a refused call is what the
	 * instance may answer, anything else is a defect worth reporting.
	 */
	#reportDefect(error: unknown): void {
		if (!(error instanceof UnexpectedResponseError)) this.#reportError(error);
	}

	#update(changed: Partial<SettingsState>): void {
		this.#state = { ...this.#state, ...changed };
		this.#onChange(this.#state);
	}
}

/** A value of the workspace was asked for while the settings show no workspace. */
export class NoWorkspaceOpenError extends Error {
	constructor() {
		super("the settings show no workspace to change a value in");
		this.name = "NoWorkspaceOpenError";
	}
}
