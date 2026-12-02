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

const SETTLE_MS = 150;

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
	packagesDirectory: PACKAGES_DIRECTORY,
	clientDirectory,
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

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
	process.on(signal, () => {
		if (isStopping) return;
		isStopping = true;
		void mode.stop().then(() => process.exit(0));
	});
}
