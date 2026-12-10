import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type ShutdownCause, shutDownOnce } from "./shutdown-trigger.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

function arrange() {
	const signals = new EventEmitter();
	const restart = Promise.withResolvers<void>();
	const { logger, entries } = recordingLogger();
	const causes: ShutdownCause[] = [];
	shutDownOnce({
		signals,
		restartRequested: restart.promise,
		logger,
		shutDown: (cause) => causes.push(cause),
	});
	return { signals, restart, entries, causes };
}

describe("shutting down the instance once", () => {
	test("shuts down for a restart as soon as it is requested", async () => {
		const { restart, entries, causes } = arrange();

		restart.resolve();
		await restart.promise;

		expect(causes).toEqual([{ reason: "restart" }]);
		expect(entries).toEqual([
			expect.objectContaining({
				level: "info",
				message: "shutting down",
				reason: "restart",
			}),
		]);
	});

	test.each(["SIGTERM", "SIGINT"] as const)(
		"shuts down at once on %s, naming the signal",
		(signal) => {
			const { signals, entries, causes } = arrange();

			signals.emit(signal);

			expect(causes).toEqual([{ signal }]);
			expect(entries).toEqual([
				expect.objectContaining({
					level: "info",
					message: "shutting down",
					signal,
				}),
			]);
		},
	);

	test.each([
		["SIGTERM", "SIGTERM"],
		["SIGTERM", "SIGINT"],
		["SIGINT", "SIGTERM"],
	] as const)(
		"ignores a %s and %s while shutting down, and logs that it did",
		(first, second) => {
			const { signals, entries, causes } = arrange();
			signals.emit(first);

			signals.emit(second);

			expect(causes).toEqual([{ signal: first }]);
			expect(entries.at(-1)).toEqual(
				expect.objectContaining({
					level: "info",
					message: "signal ignored, already shutting down",
					signal: second,
				}),
			);
		},
	);

	test("ignores a signal while shutting down for a restart", async () => {
		const { signals, restart, entries, causes } = arrange();
		restart.resolve();
		await restart.promise;

		signals.emit("SIGTERM");

		expect(causes).toEqual([{ reason: "restart" }]);
		expect(entries.at(-1)).toEqual(
			expect.objectContaining({
				message: "signal ignored, already shutting down",
				signal: "SIGTERM",
			}),
		);
	});

	test("does not shut down again for a restart that a request still in flight requests while shutting down for a signal", async () => {
		const { signals, restart, entries, causes } = arrange();
		signals.emit("SIGTERM");

		restart.resolve();
		await restart.promise;

		expect(causes).toEqual([{ signal: "SIGTERM" }]);
		expect(entries).toEqual([
			expect.objectContaining({ message: "shutting down", signal: "SIGTERM" }),
		]);
	});
});
