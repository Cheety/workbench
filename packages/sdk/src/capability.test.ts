import { describe, expect, test } from "bun:test";
import {
	type CapabilityName,
	DATABASE_CAPABILITY,
	type DatabaseCapability,
	definePlugin,
	type EventSubscriptionCapability,
	eventSubscriptionCapability,
	execCapability,
	type PluginContext,
	SECRETS_CAPABILITY,
} from "./index.ts";

const labelRenamed = { plugin: "acme/board", name: "LabelRenamed" };

describe("the capability a plugin context hands out", () => {
	test("has the type the core provides under its name", () => {
		const read = (ctx: PluginContext) => {
			const database: DatabaseCapability = ctx.capability(DATABASE_CAPABILITY);
			const subscription: EventSubscriptionCapability = ctx.capability(
				eventSubscriptionCapability(labelRenamed),
			);
			const literal: EventSubscriptionCapability = ctx.capability(
				"event:acme/board.LabelRenamed",
			);
			const secrets: undefined = ctx.capability(SECRETS_CAPABILITY);
			const binary: undefined = ctx.capability(execCapability("git"));
			return { database, subscription, literal, secrets, binary };
		};

		expect(read).toBeFunction();
	});

	test("is of unknown under a name the SDK does not know", () => {
		const read = (ctx: PluginContext, name: string) => {
			const instanceOwn: unknown = ctx.capability(name);
			// @ts-expect-error a misspelt name is of unknown, which has no schema
			const schema: string = ctx.capability("databse").schema;
			// @ts-expect-error an event capability without "." is of unknown, which has no event
			const event: string = ctx.capability("event:acme/board").event;
			return { instanceOwn, schema, event };
		};

		expect(read).toBeFunction();
	});

	test("names the families of capabilities by their prefix", () => {
		const subscription: `event:${string}.${string}` =
			eventSubscriptionCapability(labelRenamed);
		const binary: `exec:${string}` = execCapability("git");

		expect([subscription, binary]).toEqual([
			"event:acme/board.LabelRenamed",
			"exec:git",
		]);
	});
});

describe("the capabilities a plugin manifest declares", () => {
	test("accepts the built-in capabilities and the event and exec families", () => {
		const declared: readonly CapabilityName[] = [
			"database",
			"secrets",
			"exec:git",
			execCapability("git"),
			"event:acme/board.CardCreated",
			eventSubscriptionCapability(labelRenamed),
		];
		const plugin = definePlugin({
			manifest: {
				name: "acme/board",
				capabilities: declared,
			},
		});

		expect(plugin.manifest.capabilities).toEqual([
			"database",
			"secrets",
			"exec:git",
			"exec:git",
			"event:acme/board.CardCreated",
			"event:acme/board.LabelRenamed",
		]);
	});

	test("rejects a misspelled, unknown, or malformed capability name", () => {
		const plugin = definePlugin({
			manifest: {
				name: "acme/board",
				capabilities: [
					// @ts-expect-error "databse" is a misspelled built-in capability name
					"databse",
					// @ts-expect-error "teleport" is not a capability the SDK knows
					"teleport",
					// @ts-expect-error an event capability must name plugin and event separated by "."
					"event:acme/board",
				],
			},
		});

		expect(plugin.manifest.name).toBe("acme/board");
	});
});
