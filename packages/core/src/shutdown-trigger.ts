import type { SetTimer } from "./hook-timeout.ts";
import type { Logger } from "./logger.ts";

export type ShutdownSignal = "SIGTERM" | "SIGINT";

export type ShutdownCause =
	| { readonly signal: ShutdownSignal }
	| { readonly reason: "restart" };

export type SignalSource = {
	on(signal: ShutdownSignal, listener: () => void): unknown;
};

export type ShutdownTriggers = {
	readonly signals: SignalSource;
	readonly restartRequested: Promise<void>;
	readonly restartDelay: { readonly ms: number; readonly setTimer: SetTimer };
	readonly logger: Logger;
	readonly shutDown: (cause: ShutdownCause) => void;
};

export function shutDownOnce(triggers: ShutdownTriggers): void {
	const { restartDelay, logger } = triggers;
	let isShuttingDown = false;
	const shutDown = (cause: ShutdownCause): void => {
		isShuttingDown = true;
		logger.info("shutting down", cause);
		triggers.shutDown(cause);
	};
	for (const signal of SHUTDOWN_SIGNALS)
		triggers.signals.on(signal, () => {
			if (isShuttingDown)
				logger.info("signal ignored, already shutting down", { signal });
			else shutDown({ signal });
		});
	void triggers.restartRequested.then(() =>
		restartDelay.setTimer(() => {
			if (!isShuttingDown) shutDown({ reason: "restart" });
		}, restartDelay.ms),
	);
}

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGTERM", "SIGINT"];
