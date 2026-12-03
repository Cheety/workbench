import { afterEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { createFreshDatabase, type FreshDatabase } from "./testing/postgres.ts";
import { TEST_SECRETS_KEY } from "./testing/secrets-key.ts";

const DEV_INSTANCE = new URL("./dev-instance.ts", import.meta.url).pathname;

const instances: Subprocess[] = [];
const databases: FreshDatabase[] = [];

afterEach(async () => {
	for (const instance of instances.splice(0)) {
		instance.kill("SIGKILL");
		await instance.exited;
	}
	for (const database of databases.splice(0)) await database.drop();
});

function readLog(stream: ReadableStream<Uint8Array>) {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	return {
		until: async (message: string): Promise<string> => {
			let output = "";
			while (!output.includes(`"message":"${message}"`)) {
				const { done, value } = await reader.read();
				if (done) throw new Error(`log ended before "${message}": ${output}`);
				output += decoder.decode(value, { stream: true });
			}
			return output;
		},
	};
}

describe("an instance started by bun dev", () => {
	test("shuts down gracefully once its input from bun dev ends", async () => {
		const database = await createFreshDatabase();
		databases.push(database);
		const instance = Bun.spawn([process.execPath, DEV_INSTANCE], {
			env: {
				PATH: process.env.PATH ?? "",
				DATABASE_URL: database.url,
				SECRETS_KEY: TEST_SECRETS_KEY,
				PORT: "0",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		});
		instances.push(instance);
		const log = readLog(instance.stdout);
		await log.until("instance started");

		await instance.stdin.end();

		const shutdown = await log.until("shutting down");
		expect(shutdown).toContain('"signal":"SIGTERM"');
		expect(await instance.exited).toBe(0);
	});
});
