import type { SettingLevel } from "@workbench/sdk";
import type { WorkspaceId } from "@workbench/sdk/client";
import type { Loadable, LoadableState } from "./loadable.ts";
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
	listSettings(workspace: WorkspaceId): Promise<readonly ListedSetting[]>;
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
const NOT_LISTED = { kind: "none" } as const;

const LISTING = { kind: "loading" } as const;

const NOT_LISTABLE = { kind: "failed" } as const;

/** What the editor finds out itself; the personal settings come from the shell. */
type OwnState = Omit<SettingsState, "personal">;

const UNOPENED_SETTINGS: OwnState = {
	workspace: NOT_LISTED,
	instance: { kind: "hidden" },
	outcome: null,
};

function listedAs(
	personal: LoadableState<readonly ListedSetting[]>,
): ListedSettingsState {
	switch (personal.kind) {
		case "loading":
			return LISTING;
		case "loaded":
			return { kind: "shown", settings: personal.value };
		case "failed":
			return NOT_LISTABLE;
	}
}

/** The state shown, kept with what it was made of, to tell when to make it anew. */
type Shown = {
	readonly own: OwnState;
	readonly personal: LoadableState<readonly ListedSetting[]> | null;
	readonly state: SettingsState;
};

type Options = {
	readonly api: SettingsApi;
	/**
	 * The personal settings the shell holds for everything that shows them.
	 * The editor shows them without a workspace, watches them while someone
	 * subscribes to it, and says that they changed after each change of a
	 * setting; it never asks the instance for them itself.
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
	#workspace: WorkspaceId | null = null;
	#isShowingPersonal = false;
	#unwatchPersonal: (() => void) | null = null;
	#generation = 0;
	#state = UNOPENED_SETTINGS;
	#shown: Shown = {
		own: UNOPENED_SETTINGS,
		personal: null,
		state: { ...UNOPENED_SETTINGS, personal: NOT_LISTED },
	};

	constructor({ api, personalSettings, reportError }: Options) {
		this.#api = api;
		this.#personalSettings = personalSettings;
		this.#reportError = reportError;
	}

	/** Calls `onChange` after each change of the state, until the returned function is called. */
	readonly subscribe = (onChange: () => void): (() => void) => {
		const subscriber = { onChange };
		this.#subscribers.add(subscriber);
		this.#unwatchPersonal ??= this.#personalSettings.watch(this.#notify);
		return () => {
			this.#subscribers.delete(subscriber);
			if (this.#subscribers.size > 0) return;
			this.#unwatchPersonal?.();
			this.#unwatchPersonal = null;
		};
	};

	/** The settings shown: the same object until they change. */
	readonly getSnapshot = (): SettingsState => {
		const own = this.#state;
		const personal = this.#isShowingPersonal
			? this.#personalSettings.state()
			: null;
		if (this.#shown.own !== own || this.#shown.personal !== personal)
			this.#shown = {
				own,
				personal,
				state: {
					...own,
					personal: personal === null ? NOT_LISTED : listedAs(personal),
				},
			};
		return this.#shown.state;
	};

	open(workspace: WorkspaceId | null): void {
		this.#workspace = workspace;
		this.#isShowingPersonal = workspace === null;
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
				this.#personalSettings.invalidate(),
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
			reportDefect(error, this.#reportError);
			return { kind: "failed" };
		}
	}

	/** Lists the settings of the workspace open; without one there are none to list. */
	async #listWorkspaceSettings(): Promise<void> {
		const workspace = this.#workspace;
		if (workspace === null) return;
		const generation = this.#generation;
		if (this.#state.workspace.kind !== "shown")
			this.#update({ workspace: LISTING });
		let listed: ListedSettingsState;
		try {
			listed = {
				kind: "shown",
				settings: await this.#api.listSettings(workspace),
			};
		} catch (error) {
			reportDefect(error, this.#reportError);
			listed = NOT_LISTABLE;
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
			reportDefect(error, this.#reportError);
			listed = { kind: "failed" };
		}
		if (generation === this.#generation) this.#update({ instance: listed });
	}

	#update(changed: Partial<OwnState>): void {
		this.#state = { ...this.#state, ...changed };
		this.#notify();
	}

	readonly #notify = (): void => {
		for (const { onChange } of [...this.#subscribers]) onChange();
	};
}

/** A value of the workspace was asked for while the settings show no workspace. */
export class NoWorkspaceOpenError extends Error {
	constructor() {
		super("the settings show no workspace to change a value in");
		this.name = "NoWorkspaceOpenError";
	}
}
