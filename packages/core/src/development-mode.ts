import { isAbsolute, relative, resolve, sep } from "node:path";
import { ClientBuildError } from "./client-build.ts";
import { describeThrown } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import type { Logger } from "./logger.ts";

const INSTALLED_DEPENDENCIES = "node_modules";

const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

export type InstanceProcess = {
	stop(): Promise<void>;
};

export type DevelopmentModeOptions = {
	readonly packagesDirectory: string;
	readonly clientDirectory: string;
	readonly watchPackages: (listener: (path: string) => void) => () => void;
	readonly buildClient: () => Promise<void>;
	readonly startInstance: () => InstanceProcess;
	readonly settle: { readonly ms: number; readonly setTimer: SetTimer };
	readonly logger: Logger;
};

export type DevelopmentMode = {
	stop(): Promise<void>;
};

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
		if (!isSourceFile(path, options)) return;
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

function isSourceFile(
	path: string,
	{ packagesDirectory, clientDirectory }: DevelopmentModeOptions,
): boolean {
	return (
		!path.split(sep).includes(INSTALLED_DEPENDENCIES) &&
		!TEST_FILE.test(path) &&
		!isInside(clientDirectory, resolve(packagesDirectory, path))
	);
}

function isInside(directory: string, path: string): boolean {
	const fromDirectory = relative(directory, path);
	return (
		fromDirectory !== ".." &&
		!fromDirectory.startsWith(`..${sep}`) &&
		!isAbsolute(fromDirectory)
	);
}
