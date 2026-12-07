import { parseArgs } from "node:util";
import {
	PackError,
	packPublishedPackage,
	releaseOfTag,
} from "./published-packages.ts";

const USAGE = "usage: pack.ts --tag <package>-v<version> --output <directory>";

const EXIT_PROBLEM = 1;
const EXIT_USAGE = 2;

async function main(args: readonly string[]): Promise<number> {
	let values: { tag?: string; output?: string };
	try {
		({ values } = parseArgs({
			args: [...args],
			options: { tag: { type: "string" }, output: { type: "string" } },
			strict: true,
		}));
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		process.stderr.write(`${error.message}\n${USAGE}\n`);
		return EXIT_USAGE;
	}
	if (values.tag === undefined || values.output === undefined) {
		process.stderr.write(`${USAGE}\n`);
		return EXIT_USAGE;
	}
	try {
		const release = await releaseOfTag(values.tag);
		const { file } = await packPublishedPackage(release.name, values.output);
		process.stdout.write(`tarball=${file}\ndist-tag=${release.distTag}\n`);
		return 0;
	} catch (error) {
		if (!(error instanceof PackError)) throw error;
		process.stderr.write(`${error.message}\n`);
		return EXIT_PROBLEM;
	}
}

process.exit(await main(Bun.argv.slice(2)));
