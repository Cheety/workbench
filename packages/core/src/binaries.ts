import {
	BinaryNotFoundError,
	ExecOutputTooLargeError,
	type ExecResult,
	ExecTimedOutError,
	execCapability,
	executedBinaryOf,
	InvalidExecTimeoutError,
	MAX_EXEC_OUTPUT_BYTES,
	MAX_EXEC_TIMEOUT_MS,
	type OperationContext,
	UndeclaredCapabilityError,
} from "@workbench/sdk";
import type { SetTimer } from "./hook-timeout.ts";

const BINARY_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,254}$/;

export function isExecCapability(capability: string): boolean {
	const binary = executedBinaryOf(capability);
	return binary !== undefined && BINARY_NAME.test(binary);
}

type BinaryStarting = {
	readonly plugin: string;
	readonly capabilities: readonly string[];
	readonly setTimer: SetTimer;
};

export function binaryStarterOf(
	starting: BinaryStarting,
): OperationContext["exec"] {
	return async (binary, args, { timeoutMs }) => {
		const capability = execCapability(binary);
		if (!starting.capabilities.includes(capability))
			throw new UndeclaredCapabilityError(starting.plugin, capability);
		if (!isExecTimeout(timeoutMs)) throw new InvalidExecTimeoutError(timeoutMs);
		const path = Bun.which(binary);
		if (path === null) throw new BinaryNotFoundError(binary);
		return runToEnd([path, ...args], {
			binary,
			timeoutMs,
			setTimer: starting.setTimer,
		});
	};
}

function isExecTimeout(timeoutMs: number): boolean {
	return (
		Number.isSafeInteger(timeoutMs) &&
		timeoutMs >= 1 &&
		timeoutMs <= MAX_EXEC_TIMEOUT_MS
	);
}

type KillReason = "timed_out" | "output_too_large";

type Run = {
	readonly binary: string;
	readonly timeoutMs: number;
	readonly setTimer: SetTimer;
};

async function runToEnd(
	command: readonly string[],
	{ binary, timeoutMs, setTimer }: Run,
): Promise<ExecResult> {
	// A process group of its own lets a kill reach the children the binary starts.
	const child = Bun.spawn([...command], {
		env: {},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		detached: true,
	});
	let killedBecause: KillReason | undefined;
	const killFailed = Promise.withResolvers<never>();
	const kill = (reason: KillReason) => {
		if (killedBecause !== undefined) return;
		killedBecause = reason;
		const failure = killProcessGroup(child.pid);
		if (failure !== undefined) killFailed.reject(failure);
	};
	const cancelTimer = setTimer(() => {
		if (!hasExited(child)) kill("timed_out");
	}, timeoutMs);
	try {
		const tooLarge = () => kill("output_too_large");
		const [stdout, stderr, exitCode] = await Promise.race([
			Promise.all([
				readUpToLimit(child.stdout, tooLarge),
				readUpToLimit(child.stderr, tooLarge),
				child.exited,
			]),
			killFailed.promise,
		]).catch((error: unknown) => {
			const failure = killProcessGroup(child.pid);
			throw failure === undefined
				? error
				: new AggregateError([error, failure]);
		});
		switch (killedBecause) {
			case "timed_out":
				throw new ExecTimedOutError(binary, timeoutMs);
			case "output_too_large":
				throw new ExecOutputTooLargeError(binary);
			case undefined:
				return { exitCode, stdout, stderr };
		}
	} finally {
		cancelTimer();
	}
}

function hasExited(child: Bun.Subprocess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

function killProcessGroup(pid: number): unknown {
	try {
		process.kill(-pid, "SIGKILL");
		return undefined;
	} catch (error) {
		// The group is gone once the binary and its children have all ended.
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return undefined;
		return error;
	}
}

async function readUpToLimit(
	stream: ReadableStream<Uint8Array>,
	exceeded: () => void,
): Promise<string> {
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for await (const chunk of stream) {
		bytes += chunk.byteLength;
		if (bytes > MAX_EXEC_OUTPUT_BYTES) {
			exceeded();
			return "";
		}
		chunks.push(chunk);
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}
