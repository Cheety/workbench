import { describeThrown } from "./failure-reason.ts";
import type { RunningPlugins } from "./kernel.ts";
import type { Logger } from "./logger.ts";
import type { PollLoop } from "./poll-loop.ts";
import type { RealtimeHub } from "./realtime-hub.ts";
import type { RunningServer } from "./server.ts";
import { describeSystemFailure } from "./system-error.ts";

export type ExitCode = 0 | 1;

type Deactivatable = Pick<RunningPlugins, "deactivate">;

export type RunningInstance = {
	readonly stopStartingPlugins: () => void;
	readonly server: Pick<RunningServer, "stop">;
	readonly eventDelivery: Pick<PollLoop, "stop">;
	readonly jobQueue: Pick<PollLoop, "stop">;
	readonly realtime: Pick<RealtimeHub, "stop">;
	readonly plugins: Deactivatable | Promise<Deactivatable>;
	readonly database: { readonly close: () => Promise<void> };
};

export async function shutDownInstance(
	instance: RunningInstance,
	logger: Logger,
): Promise<ExitCode> {
	instance.stopStartingPlugins();
	const plugins = Promise.resolve(instance.plugins);
	// Only waits until the start has settled: deactivatePlugins reports a
	// start that failed.
	await Promise.allSettled([plugins]);
	const serverExitCode = await shutDown(instance.server, logger);
	const eventDeliveryExitCode = await stopRunning(
		instance.eventDelivery,
		"event delivery failed to stop",
		logger,
	);
	const jobQueueExitCode = await stopRunning(
		instance.jobQueue,
		"job queue failed to stop",
		logger,
	);
	const realtimeExitCode = await stopRunning(
		instance.realtime,
		"realtime notifications failed to stop",
		logger,
	);
	const pluginsExitCode = await deactivatePlugins(plugins, logger);
	const databaseExitCode = await closeDatabase(instance.database, logger);
	return serverExitCode === 0 &&
		eventDeliveryExitCode === 0 &&
		jobQueueExitCode === 0 &&
		realtimeExitCode === 0 &&
		pluginsExitCode === 0
		? databaseExitCode
		: 1;
}

async function stopRunning(
	running: { readonly stop: () => Promise<void> },
	failureMessage: string,
	logger: Logger,
): Promise<ExitCode> {
	try {
		await running.stop();
		return 0;
	} catch (error) {
		logger.error(failureMessage, {
			error: describeThrown(error),
		});
		return 1;
	}
}

async function closeDatabase(
	database: RunningInstance["database"],
	logger: Logger,
): Promise<ExitCode> {
	try {
		await database.close();
		return 0;
	} catch (error) {
		logger.error("database connections failed to close", {
			error: describeThrown(error),
		});
		return 1;
	}
}

export function reportFailedStart(
	starting: Promise<Deactivatable>,
	logger: Logger,
): Promise<Deactivatable> {
	return starting.catch((error: unknown) => {
		logger.error("plugins failed to start", {
			error: describeThrown(error),
		});
		return { deactivate: async () => "incomplete" };
	});
}

async function deactivatePlugins(
	plugins: Promise<Deactivatable>,
	logger: Logger,
): Promise<ExitCode> {
	try {
		const started = await plugins;
		return (await started.deactivate()) === "clean" ? 0 : 1;
	} catch (error) {
		logger.error("plugins failed to shut down", {
			error: describeThrown(error),
		});
		return 1;
	}
}

export async function shutDown(
	server: Pick<RunningServer, "stop">,
	logger: Logger,
): Promise<ExitCode> {
	try {
		await server.stop();
		return 0;
	} catch (error) {
		logger.error("server failed to stop", describeSystemFailure(error));
		return 1;
	}
}
