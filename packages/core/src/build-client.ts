import { fileURLToPath } from "node:url";
import {
	BuiltInSourceBuildError,
	buildBuiltInSource,
} from "./built-in-source-build.ts";
import { buildClient, ClientBuildError } from "./client-build.ts";
import {
	type ClientBuildConfig,
	loadClientBuildConfigFromEnvironment,
} from "./config.ts";
import { createLogger } from "./logger.ts";

const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));

const logger = createLogger({
	level: "info",
	now: () => new Date(),
	write: (line) => process.stdout.write(`${line}\n`),
});

function loadConfigOrExit(): ClientBuildConfig {
	const loaded = loadClientBuildConfigFromEnvironment();
	if (loaded.valid) return loaded.config;
	logger.error("invalid configuration, not building", {
		issues: loaded.issues,
	});
	process.exit(1);
}

const { clientDirectory, builtInSourcesDirectory } = loadConfigOrExit();

try {
	await buildClient({ outputDirectory: clientDirectory });
	logger.info("client built", { directory: clientDirectory });
} catch (error) {
	if (!(error instanceof ClientBuildError)) throw error;
	logger.error("client build failed", { problems: error.problems });
	process.exit(1);
}

try {
	await buildBuiltInSource({
		repository: REPOSITORY,
		sourcesDirectory: builtInSourcesDirectory,
	});
	logger.info("built-in source built", {
		directory: builtInSourcesDirectory,
	});
} catch (error) {
	if (!(error instanceof BuiltInSourceBuildError)) throw error;
	logger.error("built-in source build failed", { problems: error.problems });
	process.exit(1);
}
