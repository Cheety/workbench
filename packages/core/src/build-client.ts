import { fileURLToPath } from "node:url";
import { buildClient, ClientBuildError } from "./client-build.ts";
import {
	type ClientBuildConfig,
	InvalidConfigError,
	loadClientBuildConfigFromEnvironment,
} from "./config.ts";
import { createLogger } from "./logger.ts";

const PACKAGES_DIRECTORY = fileURLToPath(new URL("../../", import.meta.url));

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
		logger.error("invalid configuration, not building", {
			issues: error.issues,
		});
		process.exit(1);
	}
}

const { clientDirectory } = loadConfigOrExit();

try {
	await buildClient({
		packagesDirectory: PACKAGES_DIRECTORY,
		outputDirectory: clientDirectory,
	});
	logger.info("client built", { directory: clientDirectory });
} catch (error) {
	if (!(error instanceof ClientBuildError)) throw error;
	logger.error("client build failed", { problems: error.problems });
	process.exit(1);
}
