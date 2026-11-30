import { fileURLToPath } from "node:url";
import { BUILT_CLIENT_DIRECTORY } from "./client-assets.ts";
import { buildClient, ClientBuildError } from "./client-build.ts";
import { createLogger } from "./logger.ts";

const PACKAGES_DIRECTORY = fileURLToPath(new URL("../../", import.meta.url));

const logger = createLogger({
	level: "info",
	now: () => new Date(),
	write: (line) => process.stdout.write(`${line}\n`),
});

try {
	await buildClient({
		packagesDirectory: PACKAGES_DIRECTORY,
		outputDirectory: BUILT_CLIENT_DIRECTORY,
	});
	logger.info("client built", { directory: BUILT_CLIENT_DIRECTORY });
} catch (error) {
	if (!(error instanceof ClientBuildError)) throw error;
	logger.error("client build failed", { problems: error.problems });
	process.exit(1);
}
