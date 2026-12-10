import { describe, expect, test } from "bun:test";
import { Secret } from "./secret.ts";

const VALUE = "top-secret-credential";

describe("a secret", () => {
	test("returns the underlying value from reveal", () => {
		const secret = new Secret(VALUE);

		expect(secret.reveal()).toBe(VALUE);
	});

	test("renders as redacted in toString and string interpolation without revealing the value", () => {
		const secret = new Secret(VALUE);
		const interpolated = `${secret}`;

		expect(secret.toString()).toBe("[redacted]");
		expect(interpolated).toBe("[redacted]");
		expect(interpolated).not.toContain(VALUE);
	});

	test("serializes to redacted JSON without revealing the value", () => {
		const secret = new Secret(VALUE);
		const json = JSON.stringify({ secret });

		expect(JSON.stringify(secret)).toBe('"[redacted]"');
		expect(json).toBe('{"secret":"[redacted]"}');
		expect(json).not.toContain(VALUE);
	});

	test("omits the value from Bun.inspect", () => {
		const secret = new Secret(VALUE);
		const inspected = Bun.inspect(secret);

		expect(inspected).not.toContain(VALUE);
	});
});
