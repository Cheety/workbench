import { sep } from "node:path";
import { ClientBuildError } from "./client-build.ts";
import { describeThrown } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import type { Logger } from "./logger.ts";

const INSTALLED_DEPENDENCIES = "node_modules";

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

export type InstanceProcess = {
	/** Resolves once the instance has exited. */
	stop(): Promise<void>;
};

export type DevelopmentModeOptions = {
	/** Calls the listener with the path, relative to `packages/`, of each changed file; returns a function that stops watching. */
	readonly watchPackages: (listener: (path: string) => void) => () => void;
	/** Throws `ClientBuildError` when the client does not build. */
	readonly buildClient: () => Promise<void>;
	readonly startInstance: () => InstanceProcess;
	/** How long no further change must follow before a restart. */
	readonly settle: { readonly ms: number; readonly setTimer: SetTimer };
	readonly logger: Logger;
};

export type DevelopmentMode = {
	/** Stops watching, waits for the restarts already due and stops the instance. */
	stop(): Promise<void>;
};

/**
 * Builds the client, starts the instance and, after each change to a source
 * file of a package, builds the client again and restarts the instance. The
 * instance reads the built client only when it starts, so a change to the
 * client needs a restart as well.
 */
export async function startDevelopmentMode(
	options: DevelopmentModeOptions,
): Promise<DevelopmentMode> {
	const { settle, logger } = options;
	const changed = new Set<string>();
	let cancelSettle: (() => void) | undefined;
	let instance: InstanceProcess | undefined;
	let restarts: Promise<void> = Promise.resolve();

	const restartAfterChanges = async () => {
		const files = [...changed];
		changed.clear();
		if (files.length === 0) return;
		logger.info("sources changed, restarting", { files });
		await buildClient(options);
		await instance?.stop();
		instance = undefined;
		instance = options.startInstance();
	};

	const stopWatching = options.watchPackages((path) => {
		if (!isSourceFile(path)) return;
		changed.add(path);
		cancelSettle?.();
		cancelSettle = settle.setTimer(() => {
			cancelSettle = undefined;
			restarts = restarts.then(restartAfterChanges).catch((error: unknown) => {
				logger.error("restart failed", { error: describeThrown(error) });
			});
		}, settle.ms);
	});
	restarts = buildClient(options).then(() => {
		instance = options.startInstance();
	});
	await restarts;

	return {
		stop: async () => {
			cancelSettle?.();
			stopWatching();
			await restarts;
			await instance?.stop();
		},
	};
}

export type SpawnedProcess = {
	kill(signal: "SIGTERM" | "SIGKILL"): void;
	readonly exited: Promise<unknown>;
};

export type GracePeriod = { readonly ms: number; readonly setTimer: SetTimer };

/**
 * Sends `SIGTERM` to the process of an instance, `SIGKILL` once the grace
 * period has passed without it exiting, and resolves once it has exited.
 */
export async function stopInstanceProcess(
	process: SpawnedProcess,
	grace: GracePeriod,
	logger: Logger,
): Promise<void> {
	process.kill("SIGTERM");
	const cancelKill = grace.setTimer(() => {
		logger.warn("instance not stopped in time, killing", {
			graceMs: grace.ms,
		});
		process.kill("SIGKILL");
	}, grace.ms);
	await process.exited;
	cancelKill();
}

async function buildClient({
	buildClient: build,
	logger,
}: DevelopmentModeOptions): Promise<void> {
	try {
		await build();
		logger.info("client built");
	} catch (error) {
		if (!(error instanceof ClientBuildError)) throw error;
		logger.error("client build failed", { problems: error.problems });
	}
}

function isSourceFile(path: string): boolean {
	return (
		!path.split(sep).includes(INSTALLED_DEPENDENCIES) && !TEST_FILE.test(path)
	);
}
