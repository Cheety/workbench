import { describe, expect, test } from "bun:test";
import { isSourceToken } from "./source-token.ts";

describe("a token for a private source", () => {
	test.each([
		["a forge token", "ghp_0123456789abcdefABCDEF", true],
		["every visible ASCII character", "!~{}[]<>|\\/'\"`", true],
		["4096 characters", "t".repeat(4096), true],
		["nothing", "", false],
		["4097 characters", "t".repeat(4097), false],
		["a space inside", "ghp_0123 4567", false],
		["an umlaut", "tök", false],
		["a line break", "ghp_0123\n4567", false],
		["a tab", "ghp_0123\t4567", false],
	])("is accepted with %s: %#", (_case, token, isAccepted) => {
		expect(isSourceToken(token)).toBe(isAccepted);
	});
});
