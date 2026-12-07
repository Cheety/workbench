import { parseArgs } from "node:util";
import { checkDependenciesPublished, PackError } from "./published-packages.ts";

const USAGE =
	"usage: check-dependencies.ts --tarball <package tarball> --registry <url>";

const REGISTRY_TIMEOUT_MS = 30_000;

const EXIT_PROBLEM = 1;
const EXIT_USAGE = 2;

async function main(args: readonly string[]): Promise<number> {
	let values: { tarball?: string; registry?: string };
	try {
		({ values } = parseArgs({
			args: [...args],
			options: { tarball: { type: "string" }, registry: { type: "string" } },
			strict: true,
		}));
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		process.stderr.write(`${error.message}\n${USAGE}\n`);
		return EXIT_USAGE;
	}
	if (values.tarball === undefined || values.registry === undefined) {
		process.stderr.write(`${USAGE}\n`);
		return EXIT_USAGE;
	}
	try {
		await checkDependenciesPublished(values.tarball, {
			url: values.registry,
			token: Bun.env.NPM_CONFIG_TOKEN,
			timeoutMs: REGISTRY_TIMEOUT_MS,
		});
		return 0;
	} catch (error) {
		if (!(error instanceof PackError)) throw error;
		process.stderr.write(`${error.message}\n`);
		return EXIT_PROBLEM;
	}
}

process.exit(await main(Bun.argv.slice(2)));
