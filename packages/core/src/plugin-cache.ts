import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { systemFailureReason } from "./system-error.ts";

const SDK_PACKAGE = "@workbench/sdk";

const RUN_PREFIX = "run-";

const RUN_NAME = /^run-(\d+)-(.+)-[A-Za-z0-9]{6}$/;

/**
 * The process of an instance on its host. Several instances may share one
 * plugin cache; each start extracts into a run directory of its own, and a
 * later start on the same host removes the run directory once its process
 * has ended.
 */
export type InstanceProcess = {
	readonly hostname: string;
	readonly pid: number;
};

/** The run directory one start of an instance extracts its artifacts into. */
export type ArtifactCache = { readonly directory: string };

/**
 * Creates the run directory of this start below `cacheDirectory`, with the
 * SDK of the instance linked for the server bundles, and removes the run
 * directories of ended instances on the same host. Run directories of other
 * hosts stay, since their processes cannot be seen from here. Throws the
 * system error when the cache cannot be created or written.
 */
export async function prepareArtifactCache(
	cacheDirectory: string,
	owner: InstanceProcess,
): Promise<ArtifactCache> {
	await mkdir(cacheDirectory, { recursive: true });
	await removeEndedRuns(cacheDirectory, owner);
	const directory = await mkdtemp(
		join(
			cacheDirectory,
			`${RUN_PREFIX}${owner.pid}-${hostLabel(owner.hostname)}-`,
		),
	);
	const link = join(directory, "node_modules", SDK_PACKAGE);
	await mkdir(dirname(link), { recursive: true });
	await symlink(await sdkPackageRoot(), link, "dir");
	return { directory };
}

async function removeEndedRuns(
	cacheDirectory: string,
	owner: InstanceProcess,
): Promise<void> {
	const host = hostLabel(owner.hostname);
	for (const entry of await readdir(cacheDirectory)) {
		const run = RUN_NAME.exec(entry);
		if (run === null || run[2] !== host) continue;
		if (!isRunning(Number(run[1])))
			await rm(join(cacheDirectory, entry), { recursive: true, force: true });
	}
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (systemFailureReason(error) === "ESRCH") return false;
		if (systemFailureReason(error) === "EPERM") return true;
		throw error;
	}
}

function hostLabel(hostname: string): string {
	return hostname.replace(/[^A-Za-z0-9.-]/g, "_");
}

async function sdkPackageRoot(): Promise<string> {
	let directory = dirname(Bun.resolveSync(SDK_PACKAGE, import.meta.dir));
	while (!(await Bun.file(join(directory, "package.json")).exists())) {
		const parent = dirname(directory);
		if (parent === directory)
			throw new Error(`the package root of ${SDK_PACKAGE} cannot be found`);
		directory = parent;
	}
	return directory;
}
