const EXEC_CAPABILITY_PREFIX = "exec:";

export const MAX_EXEC_TIMEOUT_MS = 60_000;

export const MAX_EXEC_OUTPUT_BYTES = 1_048_576;

/** The name of the capability under which a plugin declares a binary. */
export type ExecCapabilityName = `${typeof EXEC_CAPABILITY_PREFIX}${string}`;

export function execCapability(binary: string): ExecCapabilityName {
	return `${EXEC_CAPABILITY_PREFIX}${binary}`;
}

export function executedBinaryOf(capability: string): string | undefined {
	return capability.startsWith(EXEC_CAPABILITY_PREFIX)
		? capability.slice(EXEC_CAPABILITY_PREFIX.length)
		: undefined;
}

export type ExecOptions = {
	readonly timeoutMs: number;
};

export type ExecResult = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

export class InvalidExecTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(
			`exec timeout ${timeoutMs} ms must be a whole number of milliseconds from 1 to ${MAX_EXEC_TIMEOUT_MS}`,
		);
		this.name = "InvalidExecTimeoutError";
	}
}

export class BinaryNotFoundError extends Error {
	readonly binary: string;

	constructor(binary: string) {
		super(
			`binary ${JSON.stringify(binary)} is not on the PATH of the instance`,
		);
		this.name = "BinaryNotFoundError";
		this.binary = binary;
	}
}

export class ExecTimedOutError extends Error {
	readonly binary: string;
	readonly timeoutMs: number;

	constructor(binary: string, timeoutMs: number) {
		super(
			`binary ${JSON.stringify(binary)} was killed because it ran longer than ${timeoutMs} ms`,
		);
		this.name = "ExecTimedOutError";
		this.binary = binary;
		this.timeoutMs = timeoutMs;
	}
}

export class ExecOutputTooLargeError extends Error {
	readonly binary: string;

	constructor(binary: string) {
		super(
			`binary ${JSON.stringify(binary)} was killed because it wrote more than ${MAX_EXEC_OUTPUT_BYTES} bytes to stdout or stderr`,
		);
		this.name = "ExecOutputTooLargeError";
		this.binary = binary;
	}
}
