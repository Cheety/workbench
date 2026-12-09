import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { type ShutdownCause, shutDownOnce } from "./shutdown-trigger.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import { recordingLogger } from "./testing/recording-logger.ts";

const RESTART_DELAY_MS = 1_000;

function arrange() {
	const signals = new EventEmitter();
	const restart = Promise.withResolvers<void>();
	const timer = manualTimer();
	const { logger, entries } = recordingLogger();
	const causes: ShutdownCause[] = [];
	shutDownOnce({
		signals,
		restartRequested: restart.promise,
		restartDelay: { ms: RESTART_DELAY_MS, setTimer: timer.setTimer },
		logger,
		shutDown: (cause) => causes.push(cause),
	});
	return { signals, restart, timer, entries, causes };
}

describe("shutting down the instance once", () => {
	test("waits for the restart delay before shutting down for a restart", async () => {
		const { restart, timer, entries, causes } = arrange();
		const timerSet = timer.set();
		restart.resolve();
		await timerSet;
		expect(causes).toEqual([]);

		timer.expire();

		expect(timer.delaysMs).toEqual([RESTART_DELAY_MS]);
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
		const { signals, restart, timer, entries, causes } = arrange();
		const timerSet = timer.set();
		restart.resolve();
		await timerSet;
		timer.expire();

		signals.emit("SIGTERM");

		expect(causes).toEqual([{ reason: "restart" }]);
		expect(entries.at(-1)).toEqual(
			expect.objectContaining({
				message: "signal ignored, already shutting down",
				signal: "SIGTERM",
			}),
		);
	});

	test("shuts down for a signal during the restart delay, and not again when the delay ends", async () => {
		const { signals, restart, timer, entries, causes } = arrange();
		const timerSet = timer.set();
		restart.resolve();
		await timerSet;
		signals.emit("SIGTERM");

		timer.expire();

		expect(causes).toEqual([{ signal: "SIGTERM" }]);
		expect(entries).toEqual([
			expect.objectContaining({ message: "shutting down", signal: "SIGTERM" }),
		]);
	});
});
