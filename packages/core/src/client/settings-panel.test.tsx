import { describe, expect, test } from "bun:test";
import { LocaleProvider } from "@workbench/ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { ListedSetting } from "./settings-api.ts";
import type { SettingsState } from "./settings-editor.ts";
import { SettingsPanel, type SettingsPanelProps } from "./settings-panel.tsx";

const NOTE_ORDER: ListedSetting = {
	setting: "workbench/reference.noteOrder",
	schema: { type: "string", enum: ["newestFirst", "oldestFirst"] },
	levels: ["instance", "workspace", "user"],
	default: "newestFirst",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "newestFirst" },
};

const THEME: ListedSetting = {
	setting: "core.theme",
	schema: { type: "string", enum: ["light", "dark"] },
	levels: ["instance", "user"],
	default: "light",
	values: [],
	isLocked: false,
	effective: { level: "default", value: "light" },
};

const SHOWN: SettingsState = {
	workspace: { kind: "shown", settings: [NOTE_ORDER] },
	personal: { kind: "none" },
	instance: { kind: "hidden" },
	outcome: null,
};

const DEFAULT_PROPS: SettingsPanelProps = {
	state: SHOWN,
	labels: new Map(),
	onSet: () => {},
	onClear: () => {},
	onLock: () => {},
	onUnlock: () => {},
	onShowInstance: () => {},
};

function markupOf(state: Partial<SettingsState>): string {
	return renderToStaticMarkup(
		<LocaleProvider locale="de">
			<SettingsPanel {...DEFAULT_PROPS} state={{ ...SHOWN, ...state }} />
		</LocaleProvider>,
	);
}

function textOf(state: Partial<SettingsState>): string {
	return markupOf(state)
		.replaceAll(/<[^>]+>/g, " ")
		.replaceAll(/\s+/g, " ");
}

function shownWith(setting: Partial<ListedSetting>): Partial<SettingsState> {
	return {
		workspace: { kind: "shown", settings: [{ ...NOTE_ORDER, ...setting }] },
	};
}

describe("the settings panel of the shell", () => {
	test("names each setting with its effective value and where it comes from", () => {
		expect(textOf({})).toContain(
			"workbench/reference.noteOrder Effektiver Wert: newestFirst, der Default.",
		);
	});

	test.each([
		[
			{ level: "user", value: "oldestFirst" } as const,
			"oldestFirst, dein Wert.",
		],
		[
			{ level: "workspace", value: "oldestFirst" } as const,
			"oldestFirst, der Wert des Workspace.",
		],
		[
			{ level: "instance", value: "oldestFirst" } as const,
			"oldestFirst, der Wert der Instanz.",
		],
	])("says that the effective value is %o", (effective, text) => {
		expect(textOf(shownWith({ effective }))).toContain(
			`Effektiver Wert: ${text}`,
		);
	});

	test("names a setting by the title and description its schema gives", () => {
		expect(
			textOf(
				shownWith({
					schema: {
						...NOTE_ORDER.schema,
						title: "Order of notes",
						description: "Which note comes first.",
					},
				}),
			),
		).toContain("Order of notes Which note comes first.");
	});

	test("offers the choices of the schema for the value of the workspace and of the user", () => {
		const markup = markupOf({});

		expect(
			[...markup.matchAll(/<label[^>]*>([^<]+)<\/label><select/g)].map(
				([, label]) => label,
			),
		).toEqual(["Wert des Workspace", "Dein Wert"]);
		expect(markup).toContain(
			'<option value="0" selected="">newestFirst</option><option value="1">oldestFirst</option>',
		);
	});

	test("names a setting, its choices and its effective value with the labels of its plugin", () => {
		const markup = renderToStaticMarkup(
			<LocaleProvider locale="de">
				<SettingsPanel
					{...DEFAULT_PROPS}
					labels={
						new Map([
							[
								"workbench/reference.noteOrder",
								{
									label: "Reihenfolge der Notizen",
									choices: [
										{ value: "newestFirst", label: "Neueste zuerst" },
										{ value: "oldestFirst", label: "Älteste zuerst" },
									],
								},
							],
						])
					}
				/>
			</LocaleProvider>,
		);

		expect(markup).toContain(
			'<legend class="font-medium">Reihenfolge der Notizen</legend>',
		);
		expect(markup).toContain("Effektiver Wert: Neueste zuerst, der Default.");
		expect(markup).toContain(
			'<option value="0" selected="">Neueste zuerst</option><option value="1">Älteste zuerst</option>',
		);
	});

	test("offers the value of an object setting as JSON to edit", () => {
		expect(
			markupOf(
				shownWith({
					schema: { type: "object", properties: {} },
					values: [{ level: "user", value: { columns: [1, 2] } }],
					effective: { level: "user", value: { columns: [1, 2] } },
				}),
			),
		).toContain(
			`name="value" spellCheck="false" class="min-h-24 w-full rounded-md border border-input bg-background p-2 font-mono">${"{\n  &quot;columns&quot;: [\n    1,\n    2\n  ]\n}"}</textarea>`,
		);
	});

	test("offers only the levels the setting allows", () => {
		expect(textOf(shownWith({ levels: ["instance", "user"] }))).not.toContain(
			"Wert des Workspace",
		);
	});

	test("shows the value of a level in its field", () => {
		expect(
			markupOf(
				shownWith({
					values: [{ level: "workspace", value: "oldestFirst" }],
					effective: { level: "workspace", value: "oldestFirst" },
				}),
			),
		).toContain('<option value="1" selected="">oldestFirst</option>');
	});

	test("offers to clear only a value that is set on its level", () => {
		const text = textOf(
			shownWith({ values: [{ level: "user", value: "oldestFirst" }] }),
		);

		expect([
			text.includes("Deinen Wert löschen"),
			text.includes("Wert des Workspace löschen"),
		]).toEqual([true, false]);
	});

	test("shows a locked setting as locked and its fields as not editable", () => {
		const markup = markupOf(
			shownWith({
				isLocked: true,
				effective: { level: "default", value: "newestFirst" },
			}),
		);

		expect(markup).toContain(
			"Gesperrt vom Instanz-Admin: Es zählt nur der Wert der Instanz.",
		);
		expect(markup.match(/<fieldset disabled=""/g)?.length).toBe(2);
	});

	test("offers a switch for a boolean and a number field for an integer", () => {
		const markup = markupOf({
			workspace: {
				kind: "shown",
				settings: [
					{
						...NOTE_ORDER,
						setting: "acme/board.isCompact",
						schema: { type: "boolean" },
						levels: ["user"],
						default: false,
						effective: { level: "default", value: false },
					},
					{
						...NOTE_ORDER,
						setting: "acme/board.columns",
						schema: { type: "integer", minimum: 1, maximum: 12 },
						levels: ["user"],
						default: 3,
						effective: { level: "default", value: 3 },
					},
				],
			},
		});

		expect(markup).toMatch(/<input [^>]*type="checkbox"/);
		expect(markup).toMatch(
			/<input [^>]*type="number"[^>]*min="1" max="12" step="1"[^>]*value="3"/,
		);
	});

	test("says that it cannot show a field for a schema it does not support", () => {
		const text = textOf(
			shownWith({
				schema: { anyOf: [{ type: "string" }, { type: "number" }] },
			}),
		);

		expect(text).toContain(
			"Für das Schema dieses Settings kann die Shell kein Feld zeigen.",
		);
		expect(text).not.toContain("Dein Wert");
	});

	test.each([
		[{ kind: "loading" } as const, "Die Settings werden geladen…"],
		[{ kind: "failed" } as const, "Die Settings konnten nicht geladen werden."],
		[
			{ kind: "none" } as const,
			"Du bist in keinem Workspace Mitglied, deshalb zeigt die Shell hier keine Settings eines Workspace.",
		],
	])("says how the list of settings stands: %o", (workspace, text) => {
		expect(textOf({ workspace })).toContain(text);
	});

	test("offers only the value of the user for each personal setting under its own heading", () => {
		expect(
			textOf({
				workspace: { kind: "none" },
				personal: { kind: "shown", settings: [THEME] },
			}),
		).toContain(
			"Deine Settings in jedem Workspace core.theme Effektiver Wert: light, der Default. Dein Wert light dark Deinen Wert speichern Werte der Instanz",
		);
	});

	test.each([
		[{ kind: "loading" } as const, "Die Settings werden geladen…"],
		[{ kind: "failed" } as const, "Die Settings konnten nicht geladen werden."],
	])("says how the list of personal settings stands: %o", (personal, text) => {
		expect(textOf({ workspace: { kind: "none" }, personal })).toContain(
			`Deine Settings in jedem Workspace ${text}`,
		);
	});

	test("shows no personal settings while it shows those of a workspace", () => {
		expect(textOf({})).not.toContain("Deine Settings in jedem Workspace");
	});

	test.each([
		[{ kind: "changing" } as const, "Das Setting wird gespeichert…"],
		[{ kind: "changed" } as const, "Das Setting ist gespeichert."],
		[
			{ kind: "forbidden", level: "workspace" } as const,
			"Deine Rolle erlaubt dir nicht, die Settings dieses Workspace zu ändern.",
		],
		[
			{ kind: "forbidden", level: "instance" } as const,
			"Werte der Instanz und Sperren verwaltet nur der Instanz-Admin.",
		],
		[
			{ kind: "locked" } as const,
			"Der Instanz-Admin hat das Setting gesperrt; auf dieser Ebene nimmt es keinen Wert an.",
		],
		[{ kind: "invalid" } as const, "Das Setting nimmt diesen Wert nicht an."],
		[{ kind: "failed" } as const, "Das Setting konnte nicht geändert werden."],
	])("says how the last change ended: %o", (outcome, text) => {
		expect(textOf({ outcome })).toContain(text);
	});

	test("disables every field while a change is in flight", () => {
		expect(
			markupOf({ outcome: { kind: "changing" } }).match(
				/<fieldset disabled=""/g,
			)?.length,
		).toBe(2);
	});

	test("offers to manage the values of the instance and the locks", () => {
		expect(textOf({})).toContain("Werte der Instanz und Sperren verwalten");
	});

	test("says that only the instance admin manages them", () => {
		expect(textOf({ instance: { kind: "forbidden" } })).toContain(
			"Werte der Instanz und Sperren verwaltet nur der Instanz-Admin.",
		);
	});

	test("offers the instance admin the value of the instance and the lock of each setting", () => {
		const text = textOf({
			instance: { kind: "shown", settings: [NOTE_ORDER] },
		});

		expect(text).toContain(
			"Werte der Instanz und Sperren workbench/reference.noteOrder Nicht gesperrt Wert der Instanz newestFirst oldestFirst Wert der Instanz speichern Sperren",
		);
	});

	test("offers to lift the lock of a locked setting", () => {
		expect(
			textOf({
				instance: {
					kind: "shown",
					settings: [{ ...NOTE_ORDER, isLocked: true }],
				},
			}),
		).toContain(
			"Gesperrt Wert der Instanz newestFirst oldestFirst Wert der Instanz speichern Sperre aufheben",
		);
	});

	test("lets the instance admin change the value of the instance of a locked setting", () => {
		expect(
			markupOf({
				workspace: { kind: "none" },
				instance: {
					kind: "shown",
					settings: [{ ...NOTE_ORDER, isLocked: true }],
				},
			}),
		).not.toContain(' disabled=""');
	});

	test("says when a setting takes no value of the instance", () => {
		expect(
			textOf({
				instance: {
					kind: "shown",
					settings: [{ ...NOTE_ORDER, levels: ["user"] }],
				},
			}),
		).toContain("Dieses Setting nimmt auf der Ebene Instanz keinen Wert an.");
	});
});
