const EXEC_CAPABILITY_PREFIX = "exec:";

/** Upper bound on `ExecOptions.timeoutMs`, in milliseconds. */
export const MAX_EXEC_TIMEOUT_MS = 60_000;

/**
 * Maximum bytes a binary started with `ctx.exec` may write to `stdout` or to
 * `stderr` before the instance kills its process group with
 * `ExecOutputTooLargeError`.
 */
export const MAX_EXEC_OUTPUT_BYTES = 1_048_576;

/** The name of the capability under which a plugin declares a binary. */
export type ExecCapabilityName = `${typeof EXEC_CAPABILITY_PREFIX}${string}`;

/** The capability name `exec:<binary>` a plugin declares in `manifest.capabilities` to run `binary` with `ctx.exec`. */
export function execCapability(binary: string): ExecCapabilityName {
	return `${EXEC_CAPABILITY_PREFIX}${binary}`;
}

/** The binary name of an `exec:<binary>` capability, or `undefined` for any other capability string. */
export function executedBinaryOf(capability: string): string | undefined {
	return capability.startsWith(EXEC_CAPABILITY_PREFIX)
		? capability.slice(EXEC_CAPABILITY_PREFIX.length)
		: undefined;
}

export type ExecOptions = {
	/** Whole milliseconds from `1` to `MAX_EXEC_TIMEOUT_MS`. */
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
