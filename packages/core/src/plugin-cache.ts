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

const RUN_NAME = /^run-(?<owner>.+)-[A-Za-z0-9]{6}$/;

const PID_NAMESPACE_LINK = "/proc/self/ns/pid";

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

export async function prepareArtifactCache(
	cacheDirectory: string,
	owner: InstanceProcess,
): Promise<ArtifactCache> {
	await mkdir(cacheDirectory, { recursive: true });
	await removeEndedRuns(cacheDirectory, owner);
	const directory = await mkdtemp(
		join(cacheDirectory, `${RUN_PREFIX}${ownerLabel(owner)}-`),
	);
	const link = join(directory, "node_modules", SDK_PACKAGE);
	await mkdir(dirname(link), { recursive: true });
	await symlink(await sdkPackageRoot(), link, "dir");
	return { directory };
}

/**
 * Names `owner` in a directory name, as `<pid>-<host>`; `ownerIn` reads it
 * back.
 */
export function ownerLabel(owner: InstanceProcess): string {
	return `${owner.pid}-${hostLabel(owner.host)}`;
}

const OWNER_LABEL = /^(?<pid>\d+)-(?<host>.+)$/;

export function ownerIn(label: string): InstanceProcess | null {
	const { pid, host } = OWNER_LABEL.exec(label)?.groups ?? {};
	if (pid === undefined || host === undefined) return null;
	return { host, pid: Number(pid) };
}

/**
 * Whether `owner` has ended, as far as `observer` can tell: a process on
 * another host or in another PID namespace counts as running.
 */
export function hasEnded(
	owner: InstanceProcess,
	observer: InstanceProcess,
): boolean {
	return (
		hostLabel(owner.host) === hostLabel(observer.host) && !isRunning(owner.pid)
	);
}

/**
 * Removes a directory an ended process left; one this process may not remove
 * stays.
 */
export async function removeLeftDirectory(directory: string): Promise<void> {
	try {
		await rm(directory, { recursive: true, force: true });
	} catch (error) {
		switch (systemFailureReason(error)) {
			case "EACCES":
			case "EPERM":
			case "EROFS":
				return;
			default:
				throw error;
		}
	}
}

async function removeEndedRuns(
	cacheDirectory: string,
	observer: InstanceProcess,
): Promise<void> {
	for (const entry of await readdir(cacheDirectory)) {
		const label = RUN_NAME.exec(entry)?.groups?.owner;
		const owner = label === undefined ? null : ownerIn(label);
		if (owner !== null && hasEnded(owner, observer))
			await removeLeftDirectory(join(cacheDirectory, entry));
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
