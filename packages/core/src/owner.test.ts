import { describe, expect, test } from "bun:test";
import { ownerName, pluginOwner } from "./owner.ts";
import { InvalidPluginIdError } from "./plugin-id.ts";

describe("pluginOwner", () => {
	test("names the plugin by its ID", () => {
		expect(ownerName(pluginOwner("acme/board"))).toBe("acme/board");
	});

	test.each([
		["has no publisher", "board"],
		["is the name of the core", "core"],
		["has an uppercase letter", "Acme/board"],
	])("rejects a name that %s", (_case, name) => {
		expect(() => pluginOwner(name)).toThrow(InvalidPluginIdError);
	});
});
