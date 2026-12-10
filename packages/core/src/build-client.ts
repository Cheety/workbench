import { fileURLToPath } from "node:url";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import { buildClient } from "./client-build.ts";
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

const client = await buildClient({ outputDirectory: clientDirectory });
if (!client.built) {
	logger.error("client build failed", { problems: client.problems });
	process.exit(1);
}
logger.info("client built", { directory: clientDirectory });

const builtInSource = await buildBuiltInSource({
	repository: REPOSITORY,
	sourcesDirectory: builtInSourcesDirectory,
});
if (!builtInSource.built) {
	logger.error("built-in source build failed", {
		problems: builtInSource.problems,
	});
	process.exit(1);
}
logger.info("built-in source built", { directory: builtInSourcesDirectory });
