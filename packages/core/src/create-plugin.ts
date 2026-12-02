import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLogger, type Logger } from "./logger.ts";
import {
	createPluginPackage,
	InvalidPluginNameError,
	PluginNameTakenError,
	PluginPackageExistsError,
} from "./plugin-generator.ts";

const USAGE = "usage: create-plugin --name <plugin name>";

const REPOSITORY_DIRECTORY = fileURLToPath(
	new URL("../../../", import.meta.url),
);

const PACKAGES_DIRECTORY = fileURLToPath(new URL("../../", import.meta.url));

function readName(args: readonly string[]): string | undefined {
	try {
		const { values } = parseArgs({
			args: [...args],
			options: { name: { type: "string" } },
			strict: true,
			allowPositionals: false,
		});
		return values.name;
	} catch (error) {
		if (error instanceof TypeError) return undefined;
		throw error;
	}
}

function abort(logger: Logger, reason: string, error: Error): never {
	logger.error("plugin package not created", {
		reason,
		problem: error.message,
	});
	process.exit(1);
}

const logger = createLogger({
	level: "info",
	now: () => new Date(),
	write: (line) => process.stderr.write(`${line}\n`),
});

const pluginName = readName(Bun.argv.slice(2));
if (pluginName === undefined) {
	process.stderr.write(`${USAGE}\n`);
	process.exit(1);
}

const created = await createPluginPackage({
	packagesDirectory: PACKAGES_DIRECTORY,
	pluginName,
}).catch((error: unknown) => {
	if (error instanceof InvalidPluginNameError)
		abort(logger, "invalid_name", error);
	if (error instanceof PluginNameTakenError)
		abort(logger, "plugin_name_taken", error);
	if (error instanceof PluginPackageExistsError)
		abort(logger, "package_exists", error);
	throw error;
});
logger.info("plugin package created", {
	package: created.packageName,
	directory: created.directory,
});

const install = Bun.spawn([process.execPath, "install"], {
	cwd: REPOSITORY_DIRECTORY,
	stdout: "inherit",
	stderr: "inherit",
});
const exitCode = await install.exited;
if (exitCode !== 0) {
	logger.error("dependencies not installed", { exitCode });
	process.exit(1);
}
