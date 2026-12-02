import { watch } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildClient } from "./client-build.ts";
import {
	type ClientBuildConfig,
	InvalidConfigError,
	loadClientBuildConfigFromEnvironment,
} from "./config.ts";
import {
	startDevelopmentMode,
	stopInstanceProcess,
} from "./development-mode.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { createLogger } from "./logger.ts";

const PACKAGES_DIRECTORY = fileURLToPath(new URL("../../", import.meta.url));

const INSTANCE_ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));

/** Editors write a file in several steps; a restart waits for the last. */
const SETTLE_MS = 150;

/**
 * Leaves a shutdown time for running handlers, jobs and deactivation hooks,
 * but keeps one that hangs from blocking the next restart for long.
 */
const STOP_GRACE_MS = 30_000;

const logger = createLogger({
	level: "info",
	now: () => new Date(),
	write: (line) => process.stdout.write(`${line}\n`),
});

function loadConfigOrExit(): ClientBuildConfig {
	try {
		return loadClientBuildConfigFromEnvironment();
	} catch (error) {
		if (!(error instanceof InvalidConfigError)) throw error;
		logger.error("invalid configuration, not starting", {
			issues: error.issues,
		});
		process.exit(1);
	}
}

const { clientDirectory } = loadConfigOrExit();

const instances = new Set<Bun.Subprocess>();

process.once("exit", () => {
	for (const instance of instances) instance.kill();
});

const mode = await startDevelopmentMode({
	watchPackages: (listener) => {
		const watcher = watch(
			PACKAGES_DIRECTORY,
			{ recursive: true },
			(_, path) => {
				if (path !== null) listener(path);
			},
		);
		return () => watcher.close();
	},
	buildClient: () =>
		buildClient({
			packagesDirectory: PACKAGES_DIRECTORY,
			outputDirectory: clientDirectory,
		}),
	startInstance: () => {
		// Its own process group keeps a Ctrl-C in the terminal from reaching the
		// instance as well; the development mode stops it once.
		const instance = Bun.spawn([process.execPath, INSTANCE_ENTRY], {
			stdio: ["ignore", "inherit", "inherit"],
			detached: true,
		});
		instances.add(instance);
		return {
			stop: async () => {
				await stopInstanceProcess(
					instance,
					{ ms: STOP_GRACE_MS, setTimer: setSystemTimer },
					logger,
				);
				instances.delete(instance);
			},
		};
	},
	settle: { ms: SETTLE_MS, setTimer: setSystemTimer },
	logger,
});

let isStopping = false;

// `bun dev` forwards a Ctrl-C that already reached this process, so it arrives
// twice; a listener that stays keeps the second from ending the process.
// SIGHUP comes when the terminal closes; the instance in its own session does
// not get it and would outlive the development mode.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
	process.on(signal, () => {
		if (isStopping) return;
		isStopping = true;
		void mode.stop().then(() => process.exit(0));
	});
}
