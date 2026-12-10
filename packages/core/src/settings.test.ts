import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineOperation,
	definePlugin,
	defineRight,
	defineSetting,
	type SettingDefinition,
	type SettingLevel,
} from "@workbench/sdk";
import { z } from "zod";
import type { OperationResult } from "./operation-call.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = [
	"core.listSettings",
	"core.setWorkspaceSetting",
	"core.clearWorkspaceSetting",
	"core.listInstanceSettings",
	"core.listPersonalSettings",
	"core.setInstanceSetting",
	"core.clearInstanceSetting",
	"core.lockSetting",
	"core.unlockSetting",
	"core.setUserSetting",
	"core.clearUserSetting",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const fontSize = defineSetting({
	key: "fontSize",
	schema: z.number().int().min(8).max(72),
	levels: ["instance", "workspace", "user"],
	default: 14,
});

const spellCheck = defineSetting({
	key: "spellCheck",
	schema: z.boolean(),
	levels: ["instance", "user"],
	default: true,
});

const EDITOR: PluginPackage = {
	packageName: "@example/plugin-editor",
	pluginId: "example/editor",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "example/editor" },
			settings: [fontSize, spellCheck],
		}),
};

const settingTry = defineRight({
	name: "example/editor.setting.try",
	defaultRoles: ["owner", "editor", "viewer"],
});

const readFontSize = defineOperation({
	name: "readFontSize",
	kind: "query",
	target: "workspace",
	right: settingTry.name,
	input: z.object({}),
	output: z.object({ fontSize: z.number() }),
	execute: async (_input, ctx) => ({
		fontSize: await ctx.readSetting(fontSize),
	}),
});

const readUndeclared = defineOperation({
	name: "readUndeclared",
	kind: "query",
	target: "workspace",
	right: settingTry.name,
	input: z.object({}),
	output: z.object({ value: z.json() }),
	execute: async (_input, ctx) => ({
		value: await ctx.readSetting(
			defineSetting({
				key: "undeclared",
				schema: z.string(),
				levels: ["user"],
				default: "",
			}),
		),
	}),
});

const READING_EDITOR: PluginPackage = {
	...EDITOR,
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "example/editor" },
			rights: [settingTry],
			operations: [readFontSize, readUndeclared],
			settings: [fontSize, spellCheck],
		}),
};

const FONT_SIZE_SCHEMA = {
	type: "integer",
	minimum: 8,
	maximum: 72,
};

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [EDITOR],
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

async function startInstanceDeclaring(
	settings: readonly SettingDefinition<unknown>[],
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [
			{
				...EDITOR,
				loadDefinition: async () =>
					definePlugin({ manifest: { name: "example/editor" }, settings }),
			},
		],
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

async function succeeded(result: Promise<OperationResult>): Promise<unknown> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(`the call failed with ${settled.failure.code}`);
	return settled.output;
}

const listedSetting = z.object({
	setting: z.string(),
	values: z.array(z.object({ level: z.string(), value: z.json() })),
	isLocked: z.boolean(),
	effective: z.object({ level: z.string(), value: z.json() }),
});

async function listedSettingOf(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
	setting: string,
): Promise<z.infer<typeof listedSetting> | undefined> {
	const { settings } = z.object({ settings: z.array(listedSetting) }).parse(
		await succeeded(
			harness.call({
				actor,
				workspace,
				operation: "core.listSettings",
				input: {},
			}),
		),
	);
	return settings.find((listed) => listed.setting === setting);
}

async function effectiveFontSize(
	harness: OperationHarness,
	actor: Actor,
	workspace: string,
): Promise<{ level: string; value: unknown } | undefined> {
	return (
		await listedSettingOf(harness, actor, workspace, "example/editor.fontSize")
	)?.effective;
}

type FontSizeToSet = {
	readonly level: SettingLevel;
	readonly actor: Actor;
	readonly workspace: string;
	readonly value: number;
};

async function setFontSize(
	harness: OperationHarness,
	{ level, actor, workspace, value }: FontSizeToSet,
): Promise<OperationResult> {
	switch (level) {
		case "instance":
			return harness.call({
				actor,
				workspace: null,
				operation: "core.setInstanceSetting",
				input: {
					setting: "example/editor.fontSize",
					value,
				},
			});
		case "workspace":
			return harness.call({
				actor,
				workspace,
				operation: "core.setWorkspaceSetting",
				input: {
					setting: "example/editor.fontSize",
					value,
				},
			});
		case "user":
			return harness.call({
				actor,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "example/editor.fontSize",
					value,
				},
			});
	}
}

function lockFontSize(harness: OperationHarness): Promise<OperationResult> {
	return harness.call({
		actor: ADMIN,
		workspace: null,
		operation: "core.lockSetting",
		input: {
			setting: "example/editor.fontSize",
		},
	});
}

describe("the settings listed in a workspace", () => {
	test("name each setting of an active plugin with its schema, levels and default, which applies while no level has a value", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listSettings",
			input: {},
		});

		expect(listed).toEqual({
			ok: true,
			output: {
				settings: [
					expect.objectContaining({ setting: "core.theme" }),
					{
						setting: "example/editor.fontSize",
						plugin: "example/editor",
						key: "fontSize",
						schema: expect.objectContaining(FONT_SIZE_SCHEMA),
						levels: ["instance", "workspace", "user"],
						default: 14,
						values: [],
						isLocked: false,
						effective: { level: "default", value: 14 },
					},
					{
						setting: "example/editor.spellCheck",
						plugin: "example/editor",
						key: "spellCheck",
						schema: expect.objectContaining({ type: "boolean" }),
						levels: ["instance", "user"],
						default: true,
						values: [],
						isLocked: false,
						effective: { level: "default", value: true },
					},
				],
				nextCursor: null,
			},
		});
	});
});

describe("the theme", () => {
	test("is a setting of the core, listed without any active plugin, that offers each shipped theme on the instance and user level and is light by default", async () => {
		const rawHarness = await startOperationHarness({ plugins: [] });
		harnesses.push(rawHarness);
		const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listSettings",
			input: {},
		});

		expect(listed).toEqual({
			ok: true,
			output: {
				settings: [
					{
						setting: "core.theme",
						plugin: "core",
						key: "theme",
						schema: expect.objectContaining({ enum: ["light", "dark"] }),
						levels: ["instance", "user"],
						default: "light",
						values: [],
						isLocked: false,
						effective: { level: "default", value: "light" },
					},
				],
				nextCursor: null,
			},
		});
	});

	test("takes a shipped theme as the user's value and refuses any other", async () => {
		const rawHarness = await startOperationHarness({ plugins: [] });
		harnesses.push(rawHarness);
		const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
		await harness.createUser({ id: ALICE.id, name: "alice" });

		const answers = [
			await harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "core.theme",
					value: "dark",
				},
			}),
			await harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "core.theme",
					value: "purple",
				},
			}),
		];

		expect(answers).toMatchObject([
			{ ok: true },
			{ ok: false, failure: { code: "core.invalid_setting_value" } },
		]);
	});
});

describe("the settings listed for the user without a workspace", () => {
	test("name each setting that takes no workspace value, with the values of the instance and of the caller", async () => {
		const harness = await startInstance();
		await succeeded(
			harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.setInstanceSetting",
				input: {
					setting: "core.theme",
					value: "dark",
				},
			}),
		);
		await succeeded(
			harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "example/editor.spellCheck",
					value: false,
				},
			}),
		);
		await succeeded(
			harness.call({
				actor: BOB,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "core.theme",
					value: "light",
				},
			}),
		);

		const listed = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.listPersonalSettings",
			input: {},
		});

		expect(listed).toEqual({
			ok: true,
			output: {
				settings: [
					expect.objectContaining({
						setting: "core.theme",
						values: [{ level: "instance", value: "dark" }],
						effective: { level: "instance", value: "dark" },
					}),
					expect.objectContaining({
						setting: "example/editor.spellCheck",
						levels: ["instance", "user"],
						values: [{ level: "user", value: false }],
						effective: { level: "user", value: false },
					}),
				],
				nextCursor: null,
			},
		});
	});

	test("holds the instance value of a locked setting the user chose otherwise", async () => {
		const harness = await startInstance();
		await succeeded(
			harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.setUserSetting",
				input: {
					setting: "core.theme",
					value: "dark",
				},
			}),
		);
		await succeeded(
			harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.lockSetting",
				input: { setting: "core.theme" },
			}),
		);

		const listed = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.listPersonalSettings",
			input: {
				limit: 1,
			},
		});

		expect(listed).toMatchObject({
			ok: true,
			output: {
				settings: [
					{
						setting: "core.theme",
						isLocked: true,
						effective: { level: "default", value: "light" },
					},
				],
				nextCursor: expect.any(String),
			},
		});
	});
});

describe("a page of the settings", () => {
	const page = z.object({
		settings: z.array(z.object({ setting: z.string() })),
		nextCursor: z.string().nullable(),
	});

	test.each([
		["core.listSettings", ALICE],
		["core.listInstanceSettings", ADMIN],
	])(
		"of %s holds the first settings by name up to the limit and a cursor to the rest",
		async (operation, actor) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "viewer" },
			]);

			const listed = page.parse(
				await succeeded(
					harness.call({
						actor,
						workspace: operation === "core.listSettings" ? workspace : null,
						operation,
						input: { limit: 1 },
					}),
				),
			);

			expect(listed).toEqual({
				settings: [expect.objectContaining({ setting: "core.theme" })],
				nextCursor: expect.any(String),
			});
		},
	);

	test("after the cursor of the page before holds the rest and no cursor", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);
		const first = page.parse(
			await succeeded(
				harness.call({
					actor: ALICE,
					workspace,
					operation: "core.listSettings",
					input: { limit: 2 },
				}),
			),
		);

		const next = page.parse(
			await succeeded(
				harness.call({
					actor: ALICE,
					workspace,
					operation: "core.listSettings",
					input: {
						limit: 2,
						cursor: first.nextCursor,
					},
				}),
			),
		);

		expect(next).toEqual({
			settings: [
				expect.objectContaining({ setting: "example/editor.spellCheck" }),
			],
			nextCursor: null,
		});
	});

	test("rejects a cursor that names no position among the settings", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listSettings",
			input: {
				cursor: "not-a-cursor",
			},
		});

		expect(listed).toMatchObject({
			ok: false,
			failure: { code: "core.invalid_cursor", kind: "rejected" },
		});
	});
});

describe("the value of a setting that applies", () => {
	test("is the user's own before the workspace's and the instance's", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		const listed = await listedSettingOf(
			harness,
			ALICE,
			workspace,
			"example/editor.fontSize",
		);

		expect(listed).toMatchObject({
			values: [
				{ level: "instance", value: 12 },
				{ level: "workspace", value: 16 },
				{ level: "user", value: 20 },
			],
			effective: { level: "user", value: 20 },
		});
	});

	test("is the workspace's for a member without a value of their own", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		const effective = await effectiveFontSize(harness, BOB, workspace);

		expect(effective).toEqual({ level: "workspace", value: 16 });
	});

	test("is the instance's in a workspace without a value", async () => {
		const harness = await startInstance();
		const configured = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const other = await harness.createWorkspace("Sales", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace: configured,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace: configured,
				value: 16,
			}),
		);

		const effective = await effectiveFontSize(harness, ALICE, other);

		expect(effective).toEqual({ level: "instance", value: 12 });
	});

	test("falls back to the next level once a value is cleared", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		await succeeded(
			harness.call({
				actor: ALICE,
				workspace: null,
				operation: "core.clearUserSetting",
				input: {
					setting: "example/editor.fontSize",
				},
			}),
		);

		expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
			level: "workspace",
			value: 16,
		});
	});

	test("is the latest of several values set on the same level", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);

		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 18,
			}),
		);

		expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
			level: "workspace",
			value: 18,
		});
	});
});

describe("a plugin reading its setting", () => {
	async function startReadingInstance(): Promise<OperationHarness> {
		const harness = await startOperationHarness({
			plugins: [READING_EDITOR],
			instanceAdmins: [ADMIN],
		});
		harnesses.push(harness);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
	}

	test("reads the effective value for the actor in the workspace", async () => {
		const harness = await startReadingInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		const read = await harness.call({
			actor: ALICE,
			workspace,
			operation: "example/editor.readFontSize",
			input: {},
		});

		expect(read).toEqual({ ok: true, output: { fontSize: 20 } });
	});

	test("reads the instance value of a locked setting the user chose otherwise", async () => {
		const harness = await startReadingInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);
		await succeeded(lockFontSize(harness));

		const read = await harness.call({
			actor: ALICE,
			workspace,
			operation: "example/editor.readFontSize",
			input: {},
		});

		expect(read).toEqual({ ok: true, output: { fontSize: 12 } });
	});

	test("fails as a defect when the plugin reads a setting it does not declare", async () => {
		const harness = await startReadingInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const read = await harness.call({
			actor: ALICE,
			workspace,
			operation: "example/editor.readUndeclared",
			input: {},
		});

		expect(read).toMatchObject({ ok: false, failure: { kind: "internal" } });
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				error: expect.objectContaining({
					name: "UndeclaredSettingError",
					message:
						'the plugin does not declare the setting "example/editor.undeclared"; a plugin reads only the settings it declares',
				}),
			}),
		);
	});
});

describe("the audit entry of a change", () => {
	test.each([
		["core.setInstanceSetting", ADMIN, { value: 12 }],
		["core.clearInstanceSetting", ADMIN, {}],
		["core.lockSetting", ADMIN, {}],
		["core.unlockSetting", ADMIN, {}],
		["core.setUserSetting", ALICE, { value: 20 }],
		["core.clearUserSetting", ALICE, {}],
	])(
		"of %s names the setting but not the value",
		async (operation, actor, input) => {
			const harness = await startInstance();

			await succeeded(
				harness.call({
					actor,
					workspace: null,
					operation,
					input: {
						setting: "example/editor.fontSize",
						...input,
					},
				}),
			);

			const listed = await succeeded(
				harness.call({
					actor: ADMIN,
					workspace: null,
					operation: "core.listInstanceAuditEntries",
					input: {
						limit: 10,
						cursor: null,
					},
				}),
			);
			expect(listed).toMatchObject({
				entries: [
					{
						operation,
						result: "succeeded",
						setting: "example/editor.fontSize",
					},
				],
			});
			expect(JSON.stringify(listed)).not.toContain('"value"');
		},
	);

	test.each([
		["core.setWorkspaceSetting", { value: 16 }],
		["core.clearWorkspaceSetting", {}],
	])(
		"of %s names the setting in the audit of the workspace",
		async (operation, input) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);

			await succeeded(
				harness.call({
					actor: ALICE,
					workspace,
					operation,
					input: {
						setting: "example/editor.fontSize",
						...input,
					},
				}),
			);

			const listed = await succeeded(
				harness.call({
					actor: ALICE,
					workspace,
					operation: "core.listAuditEntries",
					input: {
						limit: 10,
						cursor: null,
					},
				}),
			);
			expect(listed).toMatchObject({
				entries: [
					{
						operation,
						result: "succeeded",
						setting: "example/editor.fontSize",
					},
				],
			});
		},
	);
});

describe("a stored value the schema of its setting no longer accepts", () => {
	test("is passed over for the next level, as after an update of the plugin", async () => {
		const largest = { size: 72 };
		const rawHarness = await startOperationHarness({
			plugins: [
				{
					...EDITOR,
					loadDefinition: async () =>
						definePlugin({
							manifest: { name: "example/editor" },
							settings: [
								defineSetting({
									...fontSize,
									schema: z
										.number()
										.refine((size) => size <= largest.size, "Too large"),
								}),
							],
						}),
				},
			],
		});
		harnesses.push(rawHarness);
		const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		largest.size = 18;

		expect(
			await listedSettingOf(
				harness,
				ALICE,
				workspace,
				"example/editor.fontSize",
			),
		).toMatchObject({
			values: [{ level: "workspace", value: 16 }],
			effective: { level: "workspace", value: 16 },
		});
	});
});

describe("a locked setting", () => {
	test("applies the instance value over the workspace's and the user's set before the lock", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		await succeeded(lockFontSize(harness));

		expect(
			await listedSettingOf(
				harness,
				ALICE,
				workspace,
				"example/editor.fontSize",
			),
		).toMatchObject({
			isLocked: true,
			effective: { level: "instance", value: 12 },
		});
	});

	test("applies the default while the instance has no value", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);

		await succeeded(lockFontSize(harness));

		expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
			level: "default",
			value: 14,
		});
	});

	test.each(["workspace", "user"] as const)(
		"refuses a value on the level %s and keeps the one that applies",
		async (level) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);
			await succeeded(lockFontSize(harness));

			const refused = await setFontSize(harness, {
				level,
				actor: ALICE,
				workspace,
				value: 20,
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "core.setting_locked", kind: "conflict" },
			});
			expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
				level: "default",
				value: 14,
			});
		},
	);

	test("takes a new instance value", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(lockFontSize(harness));

		await succeeded(
			setFontSize(harness, {
				level: "instance",
				actor: ADMIN,
				workspace,
				value: 12,
			}),
		);

		expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
			level: "instance",
			value: 12,
		});
	});

	test("lets the lower levels apply again once unlocked", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace,
				value: 20,
			}),
		);
		await succeeded(lockFontSize(harness));

		await succeeded(
			harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.unlockSetting",
				input: {
					setting: "example/editor.fontSize",
				},
			}),
		);

		expect(
			await listedSettingOf(
				harness,
				ALICE,
				workspace,
				"example/editor.fontSize",
			),
		).toMatchObject({
			isLocked: false,
			effective: { level: "user", value: 20 },
		});
	});
});

describe("a value set on a level", () => {
	test.each(["instance", "workspace", "user"] as const)(
		"is refused on the level %s when the schema of the setting rejects it",
		async (level) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);
			const actor = level === "instance" ? ADMIN : ALICE;

			const refused = await setFontSize(harness, {
				level,
				actor,
				workspace,
				value: 200,
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "core.invalid_setting_value", kind: "rejected" },
			});
			expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
				level: "default",
				value: 14,
			});
		},
	);

	test("is refused on a level the setting does not allow", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.setWorkspaceSetting",
			input: { setting: "example/editor.spellCheck", value: false },
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "core.setting_level_not_allowed", kind: "rejected" },
		});
		expect(
			await listedSettingOf(
				harness,
				ALICE,
				workspace,
				"example/editor.spellCheck",
			),
		).toMatchObject({ values: [], effective: { level: "default" } });
	});

	test.each([
		["core.setInstanceSetting", ADMIN],
		["core.setUserSetting", ALICE],
	] as const)(
		"is refused by %s for a setting that takes values only in a workspace",
		async (operation, actor) => {
			const harness = await startInstanceDeclaring([
				defineSetting({ ...fontSize, levels: ["workspace"] }),
			]);
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);

			const refused = await harness.call({
				actor,
				workspace: null,
				operation,
				input: {
					setting: "example/editor.fontSize",
					value: 16,
				},
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "core.setting_level_not_allowed", kind: "rejected" },
			});
			expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
				level: "default",
				value: 14,
			});
		},
	);

	test("is stored as the schema of the setting puts it", async () => {
		const harness = await startInstanceDeclaring([
			defineSetting({
				key: "theme",
				schema: z.string().trim(),
				levels: ["user"],
				default: "light",
			}),
		]);
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
		]);

		const set = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.setUserSetting",
			input: {
				setting: "example/editor.theme",
				value: "  dark  ",
			},
		});

		expect(set).toMatchObject({ ok: true, output: { value: "dark" } });
		expect(
			await listedSettingOf(harness, ALICE, workspace, "example/editor.theme"),
		).toMatchObject({
			values: [{ level: "user", value: "dark" }],
			effective: { level: "user", value: "dark" },
		});
	});

	test("is refused for a setting no active plugin declares", async () => {
		const harness = await startInstance();

		const refused = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.setUserSetting",
			input: {
				setting: "example/editor.lineHeight",
				value: 2,
			},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "core.setting_not_found", kind: "not_found" },
		});
	});

	test("is refused for a setting under the name of the core that the core does not declare", async () => {
		const harness = await startInstance();

		const refused = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.setUserSetting",
			input: {
				setting: "core.fontSize",
				value: 2,
			},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: {
				code: "core.setting_not_found",
				kind: "not_found",
				detail:
					'no active plugin and not the core declares the setting "core.fontSize"',
			},
		});
	});

	test("on the user level applies to the user in every workspace and to no other member", async () => {
		const harness = await startInstance();
		const accounts = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "viewer" },
			{ actor: BOB, role: "viewer" },
		]);
		const sales = await harness.createWorkspace("Sales", [
			{ actor: ALICE, role: "viewer" },
		]);

		await succeeded(
			setFontSize(harness, {
				level: "user",
				actor: ALICE,
				workspace: accounts,
				value: 20,
			}),
		);

		expect([
			await effectiveFontSize(harness, ALICE, accounts),
			await effectiveFontSize(harness, ALICE, sales),
			await effectiveFontSize(harness, BOB, accounts),
		]).toEqual([
			{ level: "user", value: 20 },
			{ level: "user", value: 20 },
			{ level: "default", value: 14 },
		]);
	});
});

describe("the size of a value", () => {
	const recentSizes = defineSetting({
		key: "recentSizes",
		schema: z.array(z.number()),
		levels: ["user"],
		default: [],
	});
	const signature = defineSetting({
		key: "signature",
		schema: z.string(),
		levels: ["user"],
		default: "",
	});

	test("refuses a value over 65536 bytes as Postgres writes it, though its compact JSON is smaller", async () => {
		const harness = await startInstanceDeclaring([recentSizes]);
		const zeros = new Array(30_000).fill(0);

		const refused = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.setUserSetting",
			input: {
				setting: "example/editor.recentSizes",
				value: zeros,
			},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "core.invalid_setting_value", kind: "rejected" },
		});
	});

	test("takes a value of exactly 65536 bytes as Postgres writes it", async () => {
		const harness = await startInstanceDeclaring([signature]);
		const longest = "x".repeat(65_536 - '""'.length);

		const taken = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.setUserSetting",
			input: {
				setting: "example/editor.signature",
				value: longest,
			},
		});

		expect(taken).toMatchObject({ ok: true });
	});
});

describe("who sets a value or a lock", () => {
	test.each([
		[
			"core.setInstanceSetting",
			{ setting: "example/editor.fontSize", value: 12 },
		],
		["core.lockSetting", { setting: "example/editor.fontSize" }],
	])(
		"refuses %s to an actor who is not an instance admin, even the owner of a workspace",
		async (operation, input) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);

			const refused = await harness.call({
				actor: ALICE,
				workspace: null,
				operation,
				input,
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "not_instance_admin", kind: "forbidden" },
			});
			expect(
				await listedSettingOf(
					harness,
					ALICE,
					workspace,
					"example/editor.fontSize",
				),
			).toMatchObject({ values: [], isLocked: false });
		},
	);

	test.each([
		["core.clearInstanceSetting", { setting: "example/editor.fontSize" }],
		["core.unlockSetting", { setting: "example/editor.fontSize" }],
	])(
		"refuses %s to an actor who is not an instance admin and keeps the value and the lock",
		async (operation, input) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);
			await succeeded(
				setFontSize(harness, {
					level: "instance",
					actor: ADMIN,
					workspace,
					value: 12,
				}),
			);
			await succeeded(lockFontSize(harness));

			const refused = await harness.call({
				actor: ALICE,
				workspace: null,
				operation,
				input,
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "not_instance_admin", kind: "forbidden" },
			});
			expect(
				await listedSettingOf(
					harness,
					ALICE,
					workspace,
					"example/editor.fontSize",
				),
			).toMatchObject({
				isLocked: true,
				effective: { level: "instance", value: 12 },
			});
		},
	);

	test("refuses the instance values and locks to an actor who is not an instance admin", async () => {
		const harness = await startInstance();

		const refused = await harness.call({
			actor: ALICE,
			workspace: null,
			operation: "core.listInstanceSettings",
			input: {},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin", kind: "forbidden" },
		});
	});

	test.each(["editor", "viewer"])(
		"refuses a workspace value to an %s, whose role lacks the right to configure the workspace",
		async (role) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role },
			]);

			const refused = await setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			});

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "missing_right", kind: "forbidden" },
			});
			expect(await effectiveFontSize(harness, ALICE, workspace)).toEqual({
				level: "default",
				value: 14,
			});
		},
	);

	test("refuses to clear a workspace value to a viewer and keeps it", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		await succeeded(
			setFontSize(harness, {
				level: "workspace",
				actor: ALICE,
				workspace,
				value: 16,
			}),
		);

		const refused = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.clearWorkspaceSetting",
			input: { setting: "example/editor.fontSize" },
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "missing_right", kind: "forbidden" },
		});
		expect(await effectiveFontSize(harness, BOB, workspace)).toEqual({
			level: "workspace",
			value: 16,
		});
	});

	test("refuses the settings of a workspace to an actor without membership as if it did not exist", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await harness.call({
			actor: BOB,
			workspace,
			operation: "core.listSettings",
			input: {},
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "workspace_not_found" },
		});
	});

	test("shows the instance admin the instance values and locks without a membership", async () => {
		const harness = await startInstance();
		await succeeded(
			harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.setInstanceSetting",
				input: {
					setting: "example/editor.fontSize",
					value: 12,
				},
			}),
		);
		await succeeded(
			harness.call({
				actor: ADMIN,
				workspace: null,
				operation: "core.lockSetting",
				input: {
					setting: "example/editor.spellCheck",
				},
			}),
		);

		const listed = await harness.call({
			actor: ADMIN,
			workspace: null,
			operation: "core.listInstanceSettings",
			input: {},
		});

		expect(listed).toMatchObject({
			ok: true,
			output: {
				settings: [
					{ setting: "core.theme", values: [], isLocked: false },
					{
						setting: "example/editor.fontSize",
						values: [{ level: "instance", value: 12 }],
						isLocked: false,
						effective: { level: "instance", value: 12 },
					},
					{
						setting: "example/editor.spellCheck",
						values: [],
						isLocked: true,
						effective: { level: "default", value: true },
					},
				],
			},
		});
	});
});
