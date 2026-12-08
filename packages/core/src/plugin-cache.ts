import {
	mkdir,
	mkdtemp,
	readdir,
	readlink,
	rm,
	symlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { systemFailureReason } from "./system-error.ts";

const SDK_PACKAGE = "@workbench/sdk";

const RUN_PREFIX = "run-";

const RUN_NAME = /^run-(?<pid>\d+)-(?<host>.+)-[A-Za-z0-9]{6}$/;

const PID_NAMESPACE_LINK = "/proc/self/ns/pid";

/**
 * A process of an instance. `host` names the processes whose PIDs it can
 * see: the hostname, on Linux together with the PID namespace, since
 * containers may share a hostname without sharing their PIDs.
 */
export type InstanceProcess = {
	readonly host: string;
	readonly pid: number;
};

export type ArtifactCache = { readonly directory: string };

export async function thisInstanceProcess(): Promise<InstanceProcess> {
	return {
		host: hostLabel(`${hostname()}${await pidNamespace()}`),
		pid: process.pid,
	};
}

/**
 * Creates the run directory of this start below `cacheDirectory`, with the
 * SDK of the instance linked for the server bundles, and first removes the
 * run directories of ended processes on the same `host`. Run directories of
 * other hosts stay, as does one this process may not remove. Throws the
 * system error when the cache cannot be created or written.
 */
export async function prepareArtifactCache(
	cacheDirectory: string,
	owner: InstanceProcess,
): Promise<ArtifactCache> {
	await mkdir(cacheDirectory, { recursive: true });
	await removeEndedRuns(cacheDirectory, owner);
	const directory = await mkdtemp(
		join(cacheDirectory, `${RUN_PREFIX}${owner.pid}-${hostLabel(owner.host)}-`),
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
	const host = hostLabel(owner.host);
	for (const entry of await readdir(cacheDirectory)) {
		const run = RUN_NAME.exec(entry)?.groups;
		if (run === undefined || run.host !== host) continue;
		if (!isRunning(Number(run.pid)))
			await removeEndedRun(join(cacheDirectory, entry));
	}
}

async function removeEndedRun(directory: string): Promise<void> {
	try {
		await rm(directory, { recursive: true, force: true });
	} catch (error) {
		switch (systemFailureReason(error)) {
			case "EACCES":
			case "EPERM":
				return;
			default:
				throw error;
		}
	}
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		switch (systemFailureReason(error)) {
			case "ESRCH":
				return false;
			case "EPERM":
				return true;
			default:
				throw error;
		}
	}
}

async function pidNamespace(): Promise<string> {
	try {
		return `.${(await readlink(PID_NAMESPACE_LINK)).replace(/\D/g, "")}`;
	} catch (error) {
		if (systemFailureReason(error) === "ENOENT") return "";
		throw error;
	}
}

function hostLabel(host: string): string {
	return host.replace(/[^A-Za-z0-9.-]/g, "_");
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
