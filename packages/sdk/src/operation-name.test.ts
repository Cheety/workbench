import { describe, expect, test } from "bun:test";
import { isOperationName } from "./operation-name.ts";

describe("the name of an operation", () => {
	test.each(["core.listWorkspaces", "workbench/reference.createNote"])(
		"is %p",
		(value) => {
			expect(isOperationName(value)).toBe(true);
		},
	);

	test.each(["", "createNote", "workbench/reference"])(
		"is not %p, which names no owner and operation",
		(value) => {
			expect(isOperationName(value)).toBe(false);
		},
	);

	test.each([undefined, null, 7, { name: "core.listWorkspaces" }])(
		"is no %p, which is no string",
		(value) => {
			expect(isOperationName(value)).toBe(false);
		},
	);
});
