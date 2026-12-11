const EXEC_CAPABILITY_PREFIX = "exec:";

/** Upper bound on `ExecOptions.timeoutMs`, in milliseconds. */
export const MAX_EXEC_TIMEOUT_MS = 60_000;

/**
 * Maximum bytes a binary started with `ctx.exec` may write to `stdout` or to
 * `stderr` before the instance kills its process group with
 * `ExecOutputTooLargeError`.
 */
export const MAX_EXEC_OUTPUT_BYTES = 1_048_576;

/**
 * Capability name `exec:<binary>` declared in `manifest.capabilities` to run
 * `<binary>` with `ctx.exec`. `<binary>` must be a bare filename (no `/`) of 1
 * to 255 ASCII letters, digits, `_`, `.`, `+`, and `-`, starting with an ASCII
 * letter, digit, or `_` (not `.`, `+`, or `-`); invalid names fail manifest
 * validation with `invalid_manifest`.
 */
export type ExecCapabilityName = `${typeof EXEC_CAPABILITY_PREFIX}${string}`;

/**
 * Capability name for `manifest.capabilities` so operations may run `binary`
 * with `ctx.exec`. Does not validate `binary`; `binary` must be a bare
 * filename matching `ExecCapabilityName`, or manifest validation fails with
 * `invalid_manifest`.
 */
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

/**
 * Result of running a declared binary with `ctx.exec` in an empty environment
 * (`env: {}`) and with closed `stdin`. Resolves even when `exitCode` is
 * non-zero; `stdout` and `stderr` are decoded as UTF-8.
 */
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
