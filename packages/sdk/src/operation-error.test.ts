import { describe, expect, test } from "bun:test";
import { OperationError } from "./operation.ts";

describe("an operation error that answers for a caught error", () => {
	test("carries the kind, the code and the detail for the caller and the caught error as its cause", () => {
		const caught = new RangeError("the archive is too large");

		const error = OperationError.causedBy(
			"rejected",
			"artifact_too_large",
			"the artifact is too large",
			caught,
		);

		expect(error).toBeInstanceOf(OperationError);
		expect(error).toMatchObject({
			name: "OperationError",
			kind: "rejected",
			code: "artifact_too_large",
			message: "the artifact is too large",
			cause: caught,
		});
	});

	test("keeps the cause out of what a serializer writes", () => {
		const error = OperationError.causedBy(
			"rejected",
			"artifact_too_large",
			"the artifact is too large",
			new RangeError("the archive is too large"),
		);

		expect(JSON.stringify(error)).toBe(
			JSON.stringify(
				new OperationError(
					"rejected",
					"artifact_too_large",
					"the artifact is too large",
				),
			),
		);
	});
});
