import { describe, expect, test } from "bun:test";
import { latestRequest } from "./latest-request.ts";

describe("latestRequest", () => {
	test("keeps the answer of the request started last", () => {
		const requests = latestRequest();
		requests.start();
		const last = requests.start();

		expect(last()).toBe(true);
	});

	test("drops the answer of a request a later one superseded", () => {
		const requests = latestRequest();
		const first = requests.start();
		requests.start();

		expect(first()).toBe(false);
	});
});
