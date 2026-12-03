import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLogger, type Logger } from "./logger.ts";
import {
	createPluginPackage,
	PluginIdTakenError,
	PluginPackageExistsError,
	ReservedPublisherError,
} from "./plugin-generator.ts";
import { InvalidPluginIdError } from "./plugin-id.ts";

const USAGE = "usage: create-plugin --name <publisher>/<name>";

type Refusal = new (...args: never[]) => Error;

const REFUSAL_REASONS: readonly (readonly [Refusal, string])[] = [
	[InvalidPluginIdError, "invalid_plugin_id"],
	[ReservedPublisherError, "reserved_publisher"],
	[PluginIdTakenError, "plugin_id_taken"],
	[PluginPackageExistsError, "package_exists"],
];

const REPOSITORY_DIRECTORY = fileURLToPath(
	new URL("../../../", import.meta.url),
);

const PACKAGES_DIRECTORY = fileURLToPath(new URL("../../", import.meta.url));

function readPluginId(args: readonly string[]): string | undefined {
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

const pluginId = readPluginId(Bun.argv.slice(2));
if (pluginId === undefined) {
	process.stderr.write(`${USAGE}\n`);
	process.exit(1);
}

const created = await createPluginPackage({
	packagesDirectory: PACKAGES_DIRECTORY,
	pluginId,
}).catch((error: unknown) => {
	for (const [refusal, reason] of REFUSAL_REASONS)
		if (error instanceof refusal) abort(logger, reason, error);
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
