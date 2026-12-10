import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLogger } from "./logger.ts";
import { createPluginPackage } from "./plugin-generator.ts";

const USAGE = "usage: create-plugin --name <publisher>/<name>";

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
});
if (created.kind === "refused") {
	logger.error("plugin package not created", {
		reason: created.reason,
		problem: created.problem,
	});
	process.exit(1);
}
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
