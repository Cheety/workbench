import { describe, expect, test } from "bun:test";
import {
	InvalidWorkspaceIdError,
	isWorkspaceId,
	workspaceId,
} from "./workspace-id.ts";

describe("a workspace ID", () => {
	test.each([
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e",
		"8B1F6C1E-52A4-4C3B-9D0E-6F1A2B3C4D5E",
		"00000000-0000-0000-0000-000000000001",
	])("accepts the UUID %s as Postgres stores it", (value) => {
		expect(isWorkspaceId(value)).toBe(true);
		expect<string>(workspaceId(value)).toBe(value);
	});

	test.each([
		"",
		"main",
		"8b1f6c1e52a44c3b9d0e6f1a2b3c4d5e",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5g",
		" 8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e",
		"8b1f6c1e-52a4-4c3b-9d0e-6f1a2b3c4d5e\n",
	])("rejects %j", (value) => {
		expect(isWorkspaceId(value)).toBe(false);
		expect(() => workspaceId(value)).toThrow(InvalidWorkspaceIdError);
	});

	test.each([undefined, null, 42, {}])("rejects the non-string %p", (value) => {
		expect(isWorkspaceId(value)).toBe(false);
	});

	test("names the rejected value in the error", () => {
		expect(() => workspaceId("main")).toThrow(
			'workspace ID "main" must be a UUID',
		);
	});
});
