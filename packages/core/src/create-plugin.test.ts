import { describe, expect, test } from "bun:test";

const COMMAND = new URL("./create-plugin.ts", import.meta.url).pathname;

async function runCommand(args: readonly string[]) {
	const command = Bun.spawn([process.execPath, COMMAND, ...args], {
		env: { PATH: process.env.PATH ?? "" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		command.exited,
		new Response(command.stdout).text(),
		new Response(command.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("creating a plugin package by command", () => {
	test.each([
		{
			case: "no plugin ID",
			pluginId: "time-tracking",
			reason: "invalid_plugin_id",
		},
		{
			case: "the reserved publisher",
			pluginId: "workbench/time-tracking",
			reason: "reserved_publisher",
		},
	])(
		"refuses with exit code 1 and the reason $reason when given $case",
		async ({ pluginId, reason }) => {
			const run = await runCommand(["--name", pluginId]);

			expect(run.exitCode).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain('"message":"plugin package not created"');
			expect(run.stderr).toContain(`"reason":"${reason}"`);
		},
	);
});
