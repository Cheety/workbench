import { parseArgs } from "node:util";
import { buildExampleMonorepo } from "./example-monorepo.ts";

const USAGE = "usage: check-install.ts --tarball <build tool tarball>";

const EXIT_PROBLEM = 1;
const EXIT_USAGE = 2;

async function main(args: readonly string[]): Promise<number> {
	let tarball: string | undefined;
	try {
		({
			values: { tarball },
		} = parseArgs({
			args: [...args],
			options: { tarball: { type: "string" } },
			strict: true,
		}));
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		process.stderr.write(`${error.message}\n${USAGE}\n`);
		return EXIT_USAGE;
	}
	if (tarball === undefined) {
		process.stderr.write(`${USAGE}\n`);
		return EXIT_USAGE;
	}
	const monorepo = await buildExampleMonorepo(tarball, Bun.env);
	try {
		for (const [step, result] of [
			["bun install", monorepo.installation],
			["workbench-build", monorepo.build],
		] as const) {
			if (result.exitCode === 0) continue;
			process.stderr.write(
				`${step} exited with ${result.exitCode}\n${result.stdout}${result.stderr}`,
			);
			return EXIT_PROBLEM;
		}
		process.stdout.write(monorepo.build.stdout);
		return 0;
	} finally {
		await monorepo.remove();
	}
}

process.exit(await main(Bun.argv.slice(2)));
