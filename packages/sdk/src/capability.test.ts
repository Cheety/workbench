import { describe, expect, test } from "bun:test";
import {
	DATABASE_CAPABILITY,
	type DatabaseCapability,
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
			return { instanceOwn, schema };
		};

		expect(read).toBeFunction();
	});

	test("names the families of capabilities by their prefix", () => {
		const subscription: `event:${string}` =
			eventSubscriptionCapability(labelRenamed);
		const binary: `exec:${string}` = execCapability("git");

		expect([subscription, binary]).toEqual([
			"event:acme/board.LabelRenamed",
			"exec:git",
		]);
	});
});
