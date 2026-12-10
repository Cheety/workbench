import { describe, expect, test } from "bun:test";
import { actorId, InvalidActorIdError, isActorId } from "./actor-id.ts";

describe("an actor ID", () => {
	test.each([
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e",
		"8B1F6C1E-52A4-4C3B-9D0E-6F1A2B3C4D5E",
		"00000000-0000-0000-0000-000000000001",
	])("accepts the UUID %s as Postgres stores it", (value) => {
		expect(isActorId(value)).toBe(true);
		expect<string>(actorId(value)).toBe(value);
	});

	test("accepts the ID under which the core itself acts", () => {
		expect(isActorId("core")).toBe(true);
		expect<string>(actorId("core")).toBe("core");
	});

	test.each([
		"",
		"admin",
		"Core",
		"core ",
		"acme/gallery",
		"8b1f6c1e52a44c3b9d0e6f1a2b3c4d5e",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5g",
		" 8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e\n",
	])("rejects %j", (value) => {
		expect(isActorId(value)).toBe(false);
		expect(() => actorId(value)).toThrow(InvalidActorIdError);
	});

	test.each([undefined, null, 42, {}])("rejects the non-string %p", (value) => {
		expect(isActorId(value)).toBe(false);
	});

	test("names the rejected value in the error", () => {
		expect(() => actorId("admin")).toThrow(
			'actor ID "admin" must be a UUID or "core"',
		);
	});
});
