import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	contribute,
	defineExtensionPoint,
	defineOperation,
	definePlugin,
	defineRight,
	type OperationContext,
	type PluginDefinition,
} from "@workbench/sdk";
import { z } from "zod";
import {
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const cardColors = defineExtensionPoint({
	plugin: "acme/board",
	name: "cardColors",
	schema: z.object({
		name: z.string().min(1),
		hex: z.string().regex(/^#[0-9a-f]{6}$/),
	}),
});

const cardRead = defineRight({
	name: "acme/board.card.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

const colorRead = defineRight({
	name: "acme/themes.color.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

const color = z.object({
	plugin: z.string(),
	value: z.object({ name: z.string(), hex: z.string() }),
});

const listCardColors = defineOperation({
	name: "listCardColors",
	kind: "query",
	target: "workspace",
	right: cardRead.name,
	input: z.object({}),
	output: z.object({ colors: z.array(color) }),
	execute: async (_input, ctx) => ({
		colors: await ctx.contributionsTo(cardColors),
	}),
});

const board = definePlugin({
	manifest: { name: "acme/board" },
	rights: [cardRead],
	operations: [listCardColors],
	extensionPoints: [cardColors],
});

const listForeignColors = defineOperation({
	name: "listForeignColors",
	kind: "query",
	target: "workspace",
	right: colorRead.name,
	input: z.object({}),
	output: z.object({ colors: z.array(color) }),
	execute: async (_input, ctx) => ({
		colors: await ctx.contributionsTo(cardColors),
	}),
});

type CardColor = { readonly name: string; readonly hex: string };

function themes(...contributions: readonly CardColor[]): PluginDefinition {
	return {
		manifest: { name: "acme/themes" },
		rights: [colorRead],
		operations: [listForeignColors],
		contributions: contributions.map((value) => contribute(cardColors, value)),
	};
}

function packageOf(definition: PluginDefinition): PluginPackage {
	return {
		packageName: `@acme/plugin-${definition.manifest.name.split("/").at(-1)}`,
		pluginId: definition.manifest.name,
		version: "1.0.0",
		loadDefinition: async () => definition,
	};
}

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

type StartedInstance = {
	readonly started: OperationHarness;
	readonly workspace: string;
};

async function started(
	definitions: readonly PluginDefinition[],
): Promise<StartedInstance> {
	harness = await startOperationHarness({
		plugins: definitions.map(packageOf),
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await harness.createWorkspace("Product", [
		{ actor: ALICE, role: "viewer" },
	]);
	return { started: harness, workspace };
}

async function call(
	{ started, workspace }: StartedInstance,
	operation: string,
): Promise<OperationResult> {
	return started.call({ actor: ALICE, workspace, operation, input: {} });
}

const taxRates = defineExtensionPoint({
	plugin: "acme/ledger",
	name: "taxRates",
	schema: z.object({ percent: z.string().transform(Number) }),
});

const rateRead = defineRight({
	name: "acme/ledger.rate.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

const listTaxRates = defineOperation({
	name: "listTaxRates",
	kind: "query",
	target: "workspace",
	right: rateRead.name,
	input: z.object({}),
	output: z.object({
		rates: z.array(
			z.object({
				plugin: z.string(),
				value: z.object({ percent: z.number() }),
			}),
		),
	}),
	execute: async (_input, ctx) => ({
		rates: await ctx.contributionsTo(taxRates),
	}),
});

const ledger = definePlugin({
	manifest: { name: "acme/ledger" },
	rights: [rateRead],
	operations: [listTaxRates],
	extensionPoints: [taxRates],
});

const germanTax = definePlugin({
	manifest: { name: "acme/german-tax" },
	contributions: [{ extensionPoint: taxRates, value: { percent: "19" } }],
});

describe("extension points of plugins", () => {
	test("hand the declaring plugin the contributions of other plugins, each with its plugin", async () => {
		const instance = await started([
			board,
			themes({ name: "Sky", hex: "#87ceeb" }, { name: "Moss", hex: "#8a9a5b" }),
		]);

		const listed = await call(instance, "acme/board.listCardColors");

		expect(listed).toEqual({
			ok: true,
			output: {
				colors: [
					{ plugin: "acme/themes", value: { name: "Sky", hex: "#87ceeb" } },
					{ plugin: "acme/themes", value: { name: "Moss", hex: "#8a9a5b" } },
				],
			},
		});
	});

	test("hand the declaring plugin a contribution as its schema transformed it at start, without transforming it again", async () => {
		const instance = await started([ledger, germanTax]);

		const listed = await call(instance, "acme/ledger.listTaxRates");

		expect(listed).toEqual({
			ok: true,
			output: {
				rates: [{ plugin: "acme/german-tax", value: { percent: 19 } }],
			},
		});
	});

	test("reject a contribution the schema of the extension point refuses and keep the others of its plugin", async () => {
		const instance = await started([
			board,
			themes(
				{ name: "Sky", hex: "sky blue" },
				{ name: "Moss", hex: "#8a9a5b" },
			),
		]);

		const listed = await call(instance, "acme/board.listCardColors");

		expect(listed).toEqual({
			ok: true,
			output: {
				colors: [
					{ plugin: "acme/themes", value: { name: "Moss", hex: "#8a9a5b" } },
				],
			},
		});
		expect(instance.started.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "contribution rejected",
				plugin: "acme/themes",
				extensionPoint: "acme/board.cardColors",
				reason: "invalid_contribution",
				detail: expect.stringContaining("hex"),
			}),
		);
	});

	test("drop a contribution to an extension point of a plugin that is not active and load the contributing plugin", async () => {
		const { started: instance } = await started([
			themes({ name: "Sky", hex: "#87ceeb" }),
		]);

		expect(instance.logEntries).toContainEqual(
			expect.objectContaining({
				message: "plugins started",
				active: ["acme/themes"],
				notLoaded: [],
			}),
		);
		expect(instance.logEntries).toContainEqual(
			expect.objectContaining({
				level: "info",
				message: "contribution dropped",
				plugin: "acme/themes",
				extensionPoint: "acme/board.cardColors",
				reason: "plugin_not_active",
			}),
		);
	});

	test("drop a contribution to an extension point the active plugin does not declare and warn the operator", async () => {
		const instance = await started([
			{ ...board, extensionPoints: [] },
			themes({ name: "Sky", hex: "#87ceeb" }),
		]);

		const listed = await call(instance, "acme/board.listCardColors");

		expect(listed).toMatchObject({ ok: false, failure: { kind: "internal" } });
		expect(instance.started.logEntries).toContainEqual(
			undeclaredExtensionPoint('"acme/board"', '"acme/board.cardColors"'),
		);
		expect(instance.started.logEntries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "contribution dropped",
				plugin: "acme/themes",
				extensionPoint: "acme/board.cardColors",
				reason: "undeclared_extension_point",
			}),
		);
	});

	test.each([
		{
			change: "reorders the list",
			execute: async (_input: unknown, ctx: OperationContext) => {
				Reflect.apply(
					Array.prototype.reverse,
					await ctx.contributionsTo(cardColors),
					[],
				);
				return { colors: [] };
			},
		},
		{
			change: "renames a contributed value",
			execute: async (_input: unknown, ctx: OperationContext) => {
				const [first] = await ctx.contributionsTo(cardColors);
				if (first !== undefined) first.value.name = "Changed";
				return { colors: [] };
			},
		},
	])(
		"hand out the contributions as accepted after an operation of the declaring plugin $change",
		async ({ execute }) => {
			const changeCardColors = defineOperation({
				...listCardColors,
				name: "changeCardColors",
				execute,
			});
			const instance = await started([
				{ ...board, operations: [listCardColors, changeCardColors] },
				themes(
					{ name: "Sky", hex: "#87ceeb" },
					{ name: "Moss", hex: "#8a9a5b" },
				),
			]);
			await call(instance, "acme/board.changeCardColors");

			const listed = await call(instance, "acme/board.listCardColors");

			expect(listed).toEqual({
				ok: true,
				output: {
					colors: [
						{ plugin: "acme/themes", value: { name: "Sky", hex: "#87ceeb" } },
						{ plugin: "acme/themes", value: { name: "Moss", hex: "#8a9a5b" } },
					],
				},
			});
		},
	);

	test("let no plugin but the declaring one read the contributions", async () => {
		const instance = await started([
			board,
			themes({ name: "Sky", hex: "#87ceeb" }),
		]);

		const listed = await call(instance, "acme/themes.listForeignColors");

		expect(listed).toMatchObject({ ok: false, failure: { kind: "internal" } });
		expect(instance.started.logEntries).toContainEqual(
			undeclaredExtensionPoint('"acme/themes"', '"acme/board.cardColors"'),
		);
	});

	test("let the declaring plugin read only through the extension point it declares, not through a copy of the same name", async () => {
		const copy = defineExtensionPoint({
			...cardColors,
			schema: z.object({ name: z.string(), hex: z.string() }),
		});
		const listCopiedColors = defineOperation({
			...listCardColors,
			name: "listCopiedColors",
			execute: async (_input, ctx) => ({
				colors: await ctx.contributionsTo(copy),
			}),
		});
		const instance = await started([
			{ ...board, operations: [listCardColors, listCopiedColors] },
			themes({ name: "Sky", hex: "#87ceeb" }),
		]);

		const listed = await call(instance, "acme/board.listCopiedColors");

		expect(listed).toMatchObject({ ok: false, failure: { kind: "internal" } });
		expect(instance.started.logEntries).toContainEqual(
			undeclaredExtensionPoint('"acme/board"', '"acme/board.cardColors"'),
		);
	});
});

function undeclaredExtensionPoint(plugin: string, extensionPoint: string) {
	return expect.objectContaining({
		message: "operation failed",
		reason: "execute_threw",
		error: expect.objectContaining({
			name: "UndeclaredExtensionPointError",
			message: expect.stringMatching(
				new RegExp(
					`${RegExp.escape(plugin)}.*${RegExp.escape(extensionPoint)}`,
				),
			),
		}),
	});
}
