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
	readonly logger: Logger;
	readonly shutDown: (cause: ShutdownCause) => void;
};

export function shutDownOnce(triggers: ShutdownTriggers): void {
	const { logger } = triggers;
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
	// The response to the restart request is still in flight; the server
	// stops without force, so it reaches the client before the server closes.
	void triggers.restartRequested.then(() => {
		if (!isShuttingDown) shutDown({ reason: "restart" });
	});
}

const SHUTDOWN_SIGNALS: readonly ShutdownSignal[] = ["SIGTERM", "SIGINT"];
