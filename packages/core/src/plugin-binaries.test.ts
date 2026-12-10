import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Actor,
	actorId,
	BinaryNotFoundError,
	defineOperation,
	definePlugin,
	defineRight,
	ExecOutputTooLargeError,
	ExecTimedOutError,
	execCapability,
	InvalidExecTimeoutError,
	MAX_EXEC_OUTPUT_BYTES,
	MAX_EXEC_TIMEOUT_MS,
	UndeclaredCapabilityError,
} from "@workbench/sdk";
import { z } from "zod";
import type { PluginPackage } from "./kernel.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import {
	type OperationHarness,
	type OperationHarnessOptions,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const TIMEOUT_MS = 5_000;

const MISSING_BINARY = "workbench-binary-that-no-path-holds";

const forgeRun = defineRight({
	name: "acme/forge.binary.run",
	defaultRoles: ["owner"],
});

const REFUSALS = [
	UndeclaredCapabilityError,
	InvalidExecTimeoutError,
	BinaryNotFoundError,
	ExecTimedOutError,
	ExecOutputTooLargeError,
];

const run = defineOperation({
	name: "runBinary",
	kind: "mutation",
	target: "workspace",
	right: forgeRun.name,
	input: z.object({
		binary: z.string(),
		args: z.array(z.string()),
		timeoutMs: z.number(),
	}),
	output: z.union([
		z.object({ exitCode: z.number(), stdout: z.string(), stderr: z.string() }),
		z.object({ refusal: z.string(), message: z.string() }),
	]),
	execute: async ({ binary, args, timeoutMs }, ctx) => {
		try {
			const { exitCode, stdout, stderr } = await ctx.exec(binary, args, {
				timeoutMs,
			});
			return { exitCode, stdout, stderr };
		} catch (error) {
			if (
				error instanceof Error &&
				REFUSALS.some((refusal) => error instanceof refusal)
			)
				return { refusal: error.name, message: error.message };
			throw error;
		}
	},
});

const forge: PluginPackage = {
	packageName: "@acme/plugin-forge",
	pluginId: "acme/forge",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: {
				name: "acme/forge",
				capabilities: [
					execCapability("printf"),
					execCapability("sh"),
					execCapability("sleep"),
					execCapability("head"),
					execCapability("env"),
					execCapability(MISSING_BINARY),
				],
			},
			rights: [forgeRun],
			operations: [run],
		}),
};

let harness: OperationHarness | undefined;

const directories: string[] = [];

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
	for (const directory of directories.splice(0))
		await rm(directory, { recursive: true });
});

async function temporaryDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-exec-"));
	directories.push(directory);
	return directory;
}

async function startForge(
	options: Partial<OperationHarnessOptions> = {},
): Promise<{ started: OperationHarness; workspace: string }> {
	const started = await startOperationHarness({ plugins: [forge], ...options });
	harness = started;
	await started.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await started.createWorkspace("Forge", [
		{ actor: ALICE, role: "owner" },
	]);
	return { started, workspace };
}

function runInput(binary: string, args: readonly string[]) {
	return { binary, args, timeoutMs: TIMEOUT_MS };
}

describe("a binary the plugin declares", () => {
	test("runs and hands back its output and exit code", async () => {
		const { started, workspace } = await startForge();

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("sh", [
				"-c",
				"printf 'to stdout'; printf 'to stderr' >&2; exit 3",
			]),
		});

		expect(result).toEqual({
			ok: true,
			output: { exitCode: 3, stdout: "to stdout", stderr: "to stderr" },
		});
	});

	test("runs without the environment of the instance", async () => {
		const { started, workspace } = await startForge();

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("env", []),
		});

		expect(result).toEqual({
			ok: true,
			output: { exitCode: 0, stdout: "", stderr: "" },
		});
	});

	test("is refused when it is not on the PATH of the instance", async () => {
		const { started, workspace } = await startForge();

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput(MISSING_BINARY, []),
		});

		expect(result).toEqual({
			ok: true,
			output: {
				refusal: "BinaryNotFoundError",
				message: `binary "${MISSING_BINARY}" is not on the PATH of the instance`,
			},
		});
	});
});

describe("a binary the plugin does not declare", () => {
	test("is refused with the UndeclaredCapabilityError of the SDK before it starts", async () => {
		const { started, workspace } = await startForge();
		const ranMarker = join(await temporaryDirectory(), "undeclared-binary-ran");

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("touch", [ranMarker]),
		});

		expect(result).toEqual({
			ok: true,
			output: {
				refusal: "UndeclaredCapabilityError",
				message:
					'plugin "acme/forge" did not declare the capability "exec:touch" in its manifest',
			},
		});
		expect(await Bun.file(ranMarker).exists()).toBe(false);
	});

	test("fails the operation with internal when the plugin does not catch the refusal", async () => {
		const unguarded = defineOperation({
			...run,
			name: "runUnguardedBinary",
			execute: (input, ctx) => ctx.exec(input.binary, input.args, input),
		});
		const { started, workspace } = await startForge({
			plugins: [
				{
					...forge,
					loadDefinition: async () =>
						definePlugin({
							manifest: { name: "acme/forge" },
							rights: [forgeRun],
							operations: [unguarded],
						}),
				},
			],
		});

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runUnguardedBinary",
			input: runInput("printf", ["ran"]),
		});

		expect(result).toEqual({
			ok: false,
			failure: expect.objectContaining({ kind: "internal" }),
		});
	});
});

describe("the arguments of a binary", () => {
	const specialArguments = (directory: string) => [
		`$(touch ${directory}/shell-ran)`,
		"`id`",
		"; echo injected",
		"&& false || true",
		"| cat",
		`> ${directory}/shell-redirect`,
		"*",
		"~",
		"$HOME",
		"a b\tc",
		"'single' \"double\" \\backslash",
		"line\nbreak",
		"",
		"-n",
	];

	test("reach the binary unchanged, never interpreted by a shell", async () => {
		const { started, workspace } = await startForge();
		const directory = await temporaryDirectory();
		const special = specialArguments(directory);

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("printf", ["[%s]", ...special]),
		});

		expect(result).toEqual({
			ok: true,
			output: {
				exitCode: 0,
				stdout: special.map((argument) => `[${argument}]`).join(""),
				stderr: "",
			},
		});
		expect(await Bun.file(join(directory, "shell-ran")).exists()).toBe(false);
		expect(await Bun.file(join(directory, "shell-redirect")).exists()).toBe(
			false,
		);
	});
});

describe("the timeout of a binary", () => {
	test("kills a binary that runs longer and refuses with ExecTimedOutError", async () => {
		const timer = manualTimer();
		const { started, workspace } = await startForge({
			execTimer: timer.setTimer,
		});

		const timerSet = timer.set();
		const running = started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("sleep", ["600"]),
		});
		await timerSet;
		timer.expire();

		expect(await running).toEqual({
			ok: true,
			output: {
				refusal: "ExecTimedOutError",
				message: `binary "sleep" was killed because it ran longer than ${TIMEOUT_MS} ms`,
			},
		});
		expect(timer.delaysMs).toEqual([TIMEOUT_MS]);
	});

	test("kills the children the binary started, too", async () => {
		const timer = manualTimer();
		const { started, workspace } = await startForge({
			execTimer: timer.setTimer,
		});
		const directory = await temporaryDirectory();
		const fifo = join(directory, "held-by-a-child");
		Bun.spawnSync(["mkfifo", fifo]);
		const heldByChild = createReadStream(fifo).resume();
		const childConnected = once(heldByChild, "ready");
		const childGone = once(heldByChild, "end");

		const timerSet = timer.set();
		const running = started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("sh", ["-c", 'sleep 600 > "$1" & wait', "sh", fifo]),
		});
		await timerSet;
		await childConnected;
		timer.expire();

		expect(await running).toEqual({
			ok: true,
			output: expect.objectContaining({ refusal: "ExecTimedOutError" }),
		});
		await childGone;
	});

	test("kills the children that still hold the output of a binary that has exited", async () => {
		const timer = manualTimer();
		const { started, workspace } = await startForge({
			execTimer: timer.setTimer,
		});

		const directory = await temporaryDirectory();
		const fifo = join(directory, "held-by-the-binary");
		Bun.spawnSync(["mkfifo", fifo]);
		const heldByBinary = createReadStream(fifo).resume();
		const binaryGone = once(heldByBinary, "end");

		const timerSet = timer.set();
		const running = started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("sh", [
				"-c",
				'exec 3> "$1"; sleep 600 3>&- &',
				"sh",
				fifo,
			]),
		});
		await timerSet;
		await binaryGone;
		timer.expire();

		expect(await running).toEqual({
			ok: true,
			output: expect.objectContaining({ refusal: "ExecTimedOutError" }),
		});
	});

	test("ends with the binary that finishes in time", async () => {
		const timer = manualTimer();
		const { started, workspace } = await startForge({
			execTimer: timer.setTimer,
		});

		await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("printf", ["done"]),
		});

		expect(timer.isPending()).toBe(false);
	});

	test.each([0, -1, 1.5, MAX_EXEC_TIMEOUT_MS + 1])(
		"of %p ms is refused before the binary starts",
		async (timeoutMs) => {
			const timer = manualTimer();
			const { started, workspace } = await startForge({
				execTimer: timer.setTimer,
			});
			const marker = join(await temporaryDirectory(), "binary-ran");

			const result = await started.call({
				actor: ALICE,
				workspace,
				operation: "acme/forge.runBinary",
				input: {
					binary: "sh",
					args: ["-c", 'touch "$1"', "sh", marker],
					timeoutMs,
				},
			});

			expect(result).toEqual({
				ok: true,
				output: expect.objectContaining({ refusal: "InvalidExecTimeoutError" }),
			});
			expect(await Bun.file(marker).exists()).toBe(false);
		},
	);
});

describe("the output of a binary", () => {
	test("is refused with ExecOutputTooLargeError once it exceeds the limit", async () => {
		const { started, workspace } = await startForge();

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("head", [
				"-c",
				String(MAX_EXEC_OUTPUT_BYTES + 1),
				"/dev/zero",
			]),
		});

		expect(result).toEqual({
			ok: true,
			output: expect.objectContaining({ refusal: "ExecOutputTooLargeError" }),
		});
	});

	test("is handed back whole at the limit", async () => {
		const { started, workspace } = await startForge();

		const result = await started.call({
			actor: ALICE,
			workspace,
			operation: "acme/forge.runBinary",
			input: runInput("head", [
				"-c",
				String(MAX_EXEC_OUTPUT_BYTES),
				"/dev/zero",
			]),
		});

		expect(result).toEqual({
			ok: true,
			output: {
				exitCode: 0,
				stdout: "\0".repeat(MAX_EXEC_OUTPUT_BYTES),
				stderr: "",
			},
		});
	});
});
