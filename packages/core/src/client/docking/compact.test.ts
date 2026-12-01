import { describe, expect, test } from "bun:test";
import { isCompactSize } from "./compact.ts";

describe("the compact presentation of a view", () => {
	test.each([
		[{ width: 256, height: 600 }, true],
		[{ width: 800, height: 48 }, true],
		[{ width: 319, height: 600 }, true],
		[{ width: 800, height: 159 }, true],
		[{ width: 320, height: 160 }, false],
		[{ width: 800, height: 600 }, false],
	])("is chosen for a view of %p: %p", (size, isCompact) => {
		expect(isCompactSize(size)).toBe(isCompact);
	});

	test("is not chosen before the view has been laid out", () => {
		expect(isCompactSize({ width: 0, height: 0 })).toBe(false);
	});
});
