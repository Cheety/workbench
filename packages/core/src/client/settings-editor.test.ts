import { describe, expect, test } from "bun:test";
import { type WorkspaceId, workspaceId } from "@workbench/sdk/client";
import { Loadable } from "./loadable.ts";
import { UnexpectedResponseError } from "./session.ts";
import type {
	InstanceSettings,
	ListedSetting,
	SettingChange,
	SettingChangeAnswer,
} from "./settings-api.ts";
import {
	type SettingsApi,
	SettingsEditor,
	type SettingsState,
} from "./settings-editor.ts";

const TRAVEL = workspaceId("00000000-0000-4000-8000-0000000074a1");

const NOTE_ORDER: ListedSetting = {
	setting: "workbench/reference.noteOrder",
	schema: { type: "string", enum: ["newestFirst", "oldestFirst"] },
	levels: ["instance", "workspace", "user"],
	default: "newestFirst",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "newestFirst" },
};

const CHOSEN_ORDER: ListedSetting = {
	...NOTE_ORDER,
	values: [{ level: "user", value: "oldestFirst" }],
	effective: { level: "user", value: "oldestFirst" },
};

type Pending<T> = {
	readonly promise: Promise<T>;
	resolve(value: T): void;
};

function pending<T>(): Pending<T> {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((onResolved) => {
		resolve = onResolved;
	});
	return { promise, resolve };
}

const THEME: ListedSetting = {
	setting: "core.theme",
	schema: { type: "string", enum: ["light", "dark"] },
	levels: ["instance", "user"],
	default: "light",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "light" },
};

const CHOSEN_THEME: ListedSetting = {
	...THEME,
	values: [{ level: "user", value: "dark" }],
	effective: { level: "user", value: "dark" },
};

type Instance = {
	readonly settings: () => Promise<readonly ListedSetting[]>;
	readonly personalSettings?: () => Promise<readonly ListedSetting[]>;
	readonly instanceSettings?: () => Promise<InstanceSettings>;
	readonly answer?: () => Promise<SettingChangeAnswer>;
};

/** What the editor asks the instance, and the request of the shell for the personal settings. */
type InstanceApi = SettingsApi & {
	readonly listPersonalSettings: () => Promise<readonly ListedSetting[]>;
};

function instanceApi({
	settings,
	personalSettings,
	instanceSettings,
	answer,
}: Instance) {
	const listed: WorkspaceId[] = [];
	const changes: SettingChange[] = [];
	const api: InstanceApi = {
		listSettings: (workspace) => {
			listed.push(workspace);
			return settings();
		},
		listPersonalSettings: () => personalSettings?.() ?? Promise.resolve([]),
		listInstanceSettings: () =>
			instanceSettings?.() ?? Promise.resolve({ kind: "forbidden" }),
		changeSetting: (change) => {
			changes.push(change);
			return answer?.() ?? Promise.resolve("changed");
		},
	};
	return { api, listed, changes };
}

function editorOn(api: InstanceApi) {
	const reported: unknown[] = [];
	const personalSettings = new Loadable(
		() => api.listPersonalSettings(),
		(error) => reported.push(error),
	);
	const editor = new SettingsEditor({
		api,
		personalSettings,
		reportError: (error) => reported.push(error),
	});
	let latest: SettingsState | undefined;
	editor.subscribe(() => {
		latest = editor.getSnapshot();
	});
	return { editor, personalSettings, latest: () => latest, reported };
}

const BAD_GATEWAY = new UnexpectedResponseError(
	"/api/workspaces/travel/operations/core.listSettings",
	502,
	null,
);

const WRONG_FORM = new Error("an answer of the wrong form");

async function settled(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

describe("the settings of the shell", () => {
	test("lists the settings of the workspace for the user when opened", async () => {
		const { api } = instanceApi({ settings: async () => [NOTE_ORDER] });
		const { editor, latest } = editorOn(api);

		editor.open(TRAVEL);
		await settled();

		expect(latest()).toEqual({
			workspace: { kind: "shown", settings: [NOTE_ORDER] },
			personal: { kind: "none" },
			instance: { kind: "hidden" },
			outcome: null,
		});
	});

	test("lists no workspace settings without a workspace", async () => {
		const { api, listed } = instanceApi({ settings: async () => [NOTE_ORDER] });
		const { editor, latest } = editorOn(api);

		editor.open(null);
		await settled();

		expect([latest()?.workspace, listed]).toEqual([{ kind: "none" }, []]);
	});

	test("lists the personal settings of the user without a workspace", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			personalSettings: async () => [THEME],
		});
		const { editor, latest } = editorOn(api);

		editor.open(null);
		await settled();

		expect(latest()).toEqual({
			workspace: { kind: "none" },
			personal: { kind: "shown", settings: [THEME] },
			instance: { kind: "hidden" },
			outcome: null,
		});
	});

	test("says when the personal settings cannot be listed and reports a defect", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			personalSettings: () => Promise.reject(WRONG_FORM),
		});
		const { editor, latest, reported } = editorOn(api);

		editor.open(null);
		await settled();

		expect([latest()?.personal, reported]).toEqual([
			{ kind: "failed" },
			[WRONG_FORM],
		]);
	});

	test("sets the value of the user without a workspace and lists the personal settings again", async () => {
		const lists = [[THEME], [CHOSEN_THEME]];
		const { api, changes } = instanceApi({
			settings: async () => [NOTE_ORDER],
			personalSettings: async () => lists.shift() ?? [],
		});
		const { editor, latest } = editorOn(api);
		editor.open(null);
		await settled();

		editor.set("user", "core.theme", "dark");
		await settled();

		expect([changes, latest()]).toEqual([
			[
				{
					kind: "set",
					target: { level: "user" },
					setting: "core.theme",
					value: "dark",
				},
			],
			{
				workspace: { kind: "none" },
				personal: { kind: "shown", settings: [CHOSEN_THEME] },
				instance: { kind: "hidden" },
				outcome: { kind: "changed" },
			},
		]);
	});

	test("hands out the same state until the settings shown change", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			personalSettings: async () => [THEME],
		});
		const { editor } = editorOn(api);
		editor.open(null);
		await settled();

		const shown = editor.getSnapshot();

		expect(editor.getSnapshot()).toBe(shown);
	});

	test("asks for the personal settings once after a change, for the dialog and for what else shows them", async () => {
		let requests = 0;
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			personalSettings: async () => {
				requests += 1;
				return [THEME];
			},
		});
		const { editor, personalSettings } = editorOn(api);
		personalSettings.watch(() => {});
		editor.open(null);
		await settled();
		const before = requests;

		editor.set("user", "core.theme", "dark");
		await settled();

		expect(requests - before).toBe(1);
	});

	test.each([
		["an answer other than 2xx", BAD_GATEWAY, []],
		["an answer of the wrong form", WRONG_FORM, [WRONG_FORM]],
	])(
		"says when the settings cannot be listed for %s and reports only a defect",
		async (_reason, error, reports) => {
			const { api } = instanceApi({ settings: () => Promise.reject(error) });
			const { editor, latest, reported } = editorOn(api);

			editor.open(TRAVEL);
			await settled();

			expect([latest()?.workspace, reported]).toEqual([
				{ kind: "failed" },
				reports,
			]);
		},
	);

	test("says when the instance settings cannot be listed and reports a defect", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			instanceSettings: () => Promise.reject(WRONG_FORM),
		});
		const { editor, latest, reported } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.showInstance();
		await settled();

		expect([latest()?.instance, reported]).toEqual([
			{ kind: "failed" },
			[WRONG_FORM],
		]);
	});

	test("sets the value of the user and lists the settings again", async () => {
		const lists = [[NOTE_ORDER], [CHOSEN_ORDER]];
		const { api, changes } = instanceApi({
			settings: async () => lists.shift() ?? [],
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.set("user", "workbench/reference.noteOrder", "oldestFirst");
		await settled();

		expect([changes, latest()]).toEqual([
			[
				{
					kind: "set",
					target: { level: "user" },
					setting: "workbench/reference.noteOrder",
					value: "oldestFirst",
				},
			],
			{
				workspace: { kind: "shown", settings: [CHOSEN_ORDER] },
				personal: { kind: "none" },
				instance: { kind: "hidden" },
				outcome: { kind: "changed" },
			},
		]);
	});

	test("clears the value of the workspace in the workspace that is open", async () => {
		const { api, changes } = instanceApi({
			settings: async () => [NOTE_ORDER],
		});
		const { editor } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.clear("workspace", "workbench/reference.noteOrder");
		await settled();

		expect(changes).toEqual([
			{
				kind: "clear",
				target: { level: "workspace", workspace: TRAVEL },
				setting: "workbench/reference.noteOrder",
			},
		]);
	});

	test.each([
		["forbidden", { kind: "forbidden", level: "workspace" }],
		["locked", { kind: "locked" }],
		["invalid", { kind: "invalid" }],
	] as const)("says when the instance answers %s", async (answer, outcome) => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			answer: async () => answer,
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.set("workspace", "workbench/reference.noteOrder", "oldestFirst");
		await settled();

		expect(latest()?.outcome).toEqual(outcome);
	});

	test.each([
		["an answer other than 2xx", BAD_GATEWAY, []],
		["an answer of the wrong form", WRONG_FORM, [WRONG_FORM]],
	])(
		"says when a change fails for %s and reports only a defect",
		async (_reason, error, reports) => {
			const { api } = instanceApi({
				settings: async () => [NOTE_ORDER],
				answer: () => Promise.reject(error),
			});
			const { editor, latest, reported } = editorOn(api);
			editor.open(TRAVEL);
			await settled();

			editor.set("user", "workbench/reference.noteOrder", "oldestFirst");
			await settled();

			expect([latest()?.outcome, reported]).toEqual([
				{ kind: "failed" },
				reports,
			]);
		},
	);

	test("refuses a value the field could not read without asking the instance", async () => {
		const { api, changes } = instanceApi({
			settings: async () => [NOTE_ORDER],
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.set("user", "workbench/reference.noteOrder", undefined);
		await settled();

		expect([changes, latest()?.outcome]).toEqual([[], { kind: "invalid" }]);
	});

	test("sends one change at a time", async () => {
		const answered = pending<SettingChangeAnswer>();
		const { api, changes } = instanceApi({
			settings: async () => [NOTE_ORDER],
			answer: () => answered.promise,
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.set("user", "workbench/reference.noteOrder", "oldestFirst");
		editor.clear("user", "workbench/reference.noteOrder");
		await settled();

		expect([changes.length, latest()?.outcome]).toEqual([
			1,
			{ kind: "changing" },
		]);
	});

	test("shows the instance values and locks to the instance admin", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			instanceSettings: async () => ({
				kind: "listed",
				settings: [NOTE_ORDER],
			}),
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.showInstance();
		await settled();

		expect(latest()?.instance).toEqual({
			kind: "shown",
			settings: [NOTE_ORDER],
		});
	});

	test("says that only the instance admin manages the instance settings", async () => {
		const { api } = instanceApi({ settings: async () => [NOTE_ORDER] });
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.showInstance();
		await settled();

		expect(latest()?.instance).toEqual({ kind: "forbidden" });
	});

	test("locks a setting and lists the settings of both the instance and the workspace again", async () => {
		const locked = { ...NOTE_ORDER, isLocked: true };
		const workspaceLists = [[NOTE_ORDER], [locked]];
		const instanceLists = [[NOTE_ORDER], [locked]];
		const { api, changes } = instanceApi({
			settings: async () => workspaceLists.shift() ?? [],
			instanceSettings: async () => ({
				kind: "listed",
				settings: instanceLists.shift() ?? [],
			}),
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		editor.showInstance();
		await settled();

		editor.lock("workbench/reference.noteOrder");
		await settled();

		expect([changes, latest()]).toEqual([
			[{ kind: "lock", setting: "workbench/reference.noteOrder" }],
			{
				workspace: { kind: "shown", settings: [locked] },
				personal: { kind: "none" },
				instance: { kind: "shown", settings: [locked] },
				outcome: { kind: "changed" },
			},
		]);
	});

	test("says that the instance refused a lock as forbidden on the instance level", async () => {
		const { api } = instanceApi({
			settings: async () => [NOTE_ORDER],
			answer: async () => "forbidden",
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		await settled();

		editor.unlock("workbench/reference.noteOrder");
		await settled();

		expect(latest()?.outcome).toEqual({ kind: "forbidden", level: "instance" });
	});

	test("ignores the list of a workspace that is no longer open", async () => {
		const first = pending<readonly ListedSetting[]>();
		const lists = [first.promise, Promise.resolve([CHOSEN_ORDER])];
		const { api } = instanceApi({
			settings: () => lists.shift() ?? Promise.resolve([]),
		});
		const { editor, latest } = editorOn(api);
		editor.open(TRAVEL);
		editor.open(TRAVEL);
		await settled();

		first.resolve([NOTE_ORDER]);
		await settled();

		expect(latest()?.workspace).toEqual({
			kind: "shown",
			settings: [CHOSEN_ORDER],
		});
	});
});
