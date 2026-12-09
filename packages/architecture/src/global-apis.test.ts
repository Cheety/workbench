import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	describeGlobalApiUse,
	findGlobalApiUses,
	GLOBAL_API_OWNERS,
	type GlobalApiOwners,
	type GlobalApiUse,
} from "./global-apis.ts";

const temporaryDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		temporaryDirectories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
});

const OWNERS: GlobalApiOwners = {
	environment: ["core/src/config.ts"],
	clock: ["core/src/main.ts"],
	randomness: ["core/src/main.ts"],
	timer: ["core/src/hook-timeout.ts"],
};

async function packagesDirectoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "workbench-architecture-"));
	temporaryDirectories.push(directory);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(directory, path)), { recursive: true });
		await writeFile(join(directory, path), content);
	}
	return directory;
}

describe("uses of a global API", () => {
	test.each([
		["environment", "const url = process.env.DATABASE_URL;"],
		["environment", 'const url = process["env"].DATABASE_URL;'],
		["environment", "const port = globalThis.process.env.PORT;"],
		["environment", "const token = Bun.env.NPM_CONFIG_TOKEN;"],
		["environment", "const mode = import.meta.env.MODE;"],
		["clock", "const at = new Date();"],
		["clock", "const at = new Date;"],
		["clock", "const at = new Date( );"],
		["clock", "const ms = Date.now();"],
		["clock", "const text = Date();"],
		["randomness", "const roll = Math.random();"],
		["randomness", "const pick = { random: Math.random };"],
		["randomness", "const id = crypto.randomUUID();"],
		["randomness", "const id = globalThis.crypto.randomUUID();"],
		["randomness", "const newId = { newId: crypto . randomUUID };"],
		["randomness", "const bytes = crypto.getRandomValues(new Uint8Array(32));"],
		["randomness", "const id = Bun.randomUUIDv7();"],
		["timer", "const timer = setTimeout(expire, delayMs);"],
		["timer", "const poll = setInterval(check, 1_000);"],
		["timer", "window.setTimeout(expire, delayMs);"],
		["timer", "const timeout = { ms: 100, setTimer: setTimeout };"],
	] as const)(
		"are found outside the owner of the %s: %s",
		async (api, source) => {
			const packages = await packagesDirectoryWith({
				"core/src/jobs.ts": `// jobs\n${source}\n`,
			});

			expect(await findGlobalApiUses(packages, OWNERS)).toEqual([
				{ file: "core/src/jobs.ts", line: 2, api },
			]);
		},
	);

	test.each([
		['import { randomBytes } from "node:crypto";', 1],
		["import { randomUUID } from 'crypto';", 1],
		['import { createHash, randomInt } from "node:crypto";', 1],
		['import { randomFillSync as fill } from "node:crypto";', 1],
		['import { randomFill } from "node:crypto";', 1],
		['import { getRandomValues } from "node:crypto";', 1],
		['import { generateKey } from "node:crypto";', 1],
		['import { generateKeySync } from "node:crypto";', 1],
		['import { generateKeyPair } from "node:crypto";', 1],
		['import { generateKeyPairSync } from "node:crypto";', 1],
		['import { generatePrime } from "node:crypto";', 1],
		['import { generatePrimeSync } from "node:crypto";', 1],
		['export { randomBytes } from "node:crypto";', 1],
		[
			'import {\n\tcreateCipheriv,\n\ttype KeyObject,\n\trandomBytes,\n} from "node:crypto";',
			4,
		],
		[
			'import * as nodeCrypto from "node:crypto";\nconst nonce = nodeCrypto.randomBytes(12);',
			2,
		],
		['import crypto from "crypto";\nconst roll = crypto . randomInt(6);', 2],
		[
			'import nodeCrypto, { createHash } from "node:crypto";\nconst nonce = nodeCrypto.randomBytes(12);',
			2,
		],
		['const { randomBytes } = require("node:crypto");', 1],
		['const { randomBytes: bytes } = require("crypto");', 1],
		[
			'const nodeCrypto = require("node:crypto");\nconst nonce = nodeCrypto.randomBytes(12);',
			2,
		],
		['const nonce = require("node:crypto").randomBytes(12);', 1],
		['const { randomUUID } = await import("node:crypto");', 1],
	] as const)(
		"are found where randomness is drawn through node:crypto: %s",
		async (source, line) => {
			const packages = await packagesDirectoryWith({
				"core/src/jobs.ts": source,
			});

			expect(await findGlobalApiUses(packages, OWNERS)).toEqual([
				{ file: "core/src/jobs.ts", line, api: "randomness" },
			]);
		},
	);

	test.each([
		['import { timingSafeEqual } from "node:crypto";'],
		['import { createHash } from "node:crypto";'],
		[
			'import {\n\tcreateCipheriv,\n\tcreateDecipheriv,\n\ttype KeyObject,\n} from "node:crypto";',
		],
		['const { createHash } = require("node:crypto");'],
		[
			'import * as nodeCrypto from "node:crypto";\nconst digest = nodeCrypto.createHash("sha256");',
		],
		['import { randomBytes } from "./random-bytes.ts";'],
		[
			'import * as random from "./random.ts";\nconst nonce = random.randomBytes(12);',
		],
		[
			"function randomBytesLength(size: number): number {\n\treturn size;\n}\nconst length = randomBytesLength(12);",
		],
		[
			"export function seal(randomBytes: RandomBytes) {\n\treturn randomBytes(12);\n}",
		],
	])(
		"are not found where node:crypto draws no randomness: %s",
		async (source) => {
			const packages = await packagesDirectoryWith({
				"core/src/jobs.ts": source,
			});

			expect(await findGlobalApiUses(packages, OWNERS)).toEqual([]);
		},
	);

	test("are not found in the owner of each global API", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/config.ts": "export const env = process.env;",
			"core/src/main.ts":
				"const now = () => new Date();\nconst random = Math.random;",
			"core/src/hook-timeout.ts": "const timer = setTimeout(expire, delayMs);",
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([]);
	});

	test("are found in an owner of another global API", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/config.ts": "export const loadedAt = Date.now();",
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([
			{ file: "core/src/config.ts", line: 1, api: "clock" },
		]);
	});

	test.each([
		['const at = new Date("2026-11-26T08:00:00.000Z");'],
		["const at = new Date(milliseconds);"],
		["const at = new Date(0);"],
		["const ms = Date.UTC(2026, 10, 26);"],
		["const due = toDate(row);"],
		["const now = (): Date => clock();"],
		["const roll = random();"],
		["const id = newId();"],
		["const id = parseRandomUUID(text);"],
		["const bytes = randomBytes(32);"],
		['const digest = await crypto.subtle.digest("SHA-256", data);'],
		["const cancel = timeout.setTimer(expire, timeout.ms);"],
		["clearTimeout(timer);"],
		["const setTimeoutMs = 100;"],
		["const timeout: HookTimeout = { ms: 100, setTimer: setSystemTimer };"],
		["const environment = config.env;"],
		['define: { "process.env.NODE_ENV": JSON.stringify("production") },'],
	])("are not found where no global API is used: %s", async (source) => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.ts": source,
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([]);
	});

	test("are found once per line in each file, sorted by file and line", async () => {
		const packages = await packagesDirectoryWith({
			"ui/src/clock.ts": "const a = new Date();\nconst b = Math.random();",
			"core/src/jobs.ts":
				"const a = Date.now(); const b = new Date();\n\nconst c = process.env;",
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([
			{ file: "core/src/jobs.ts", line: 1, api: "clock" },
			{ file: "core/src/jobs.ts", line: 3, api: "environment" },
			{ file: "ui/src/clock.ts", line: 1, api: "clock" },
			{ file: "ui/src/clock.ts", line: 2, api: "randomness" },
		]);
	});

	test("are not looked for in tests, which build their own clocks", async () => {
		const packages = await packagesDirectoryWith({
			"core/src/jobs.test.ts": "const at = new Date();",
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([]);
	});

	test("are not looked for in installed dependencies", async () => {
		const packages = await packagesDirectoryWith({
			"core/node_modules/zod/index.js": "const at = new Date();",
		});

		expect(await findGlobalApiUses(packages, OWNERS)).toEqual([]);
	});

	test.each([
		[
			"environment",
			"core/src/jobs.ts:3 reads the environment: read configuration through core/src/config.ts, in tests through core/src/testing/postgres.ts",
		],
		[
			"clock",
			"core/src/jobs.ts:3 reads the clock: take the clock as a parameter from the entry point, as core/src/main.ts does",
		],
		[
			"randomness",
			"core/src/jobs.ts:3 draws randomness: take randomness and new IDs as parameters from the entry point, as core/src/main.ts does",
		],
		[
			"timer",
			"core/src/jobs.ts:3 sets a timer: take a SetTimer as a parameter, which the entry point fills with setSystemTimer from core/src/hook-timeout.ts",
		],
	] as const)(
		"are described with the path to the owner of the %s",
		(api, description) => {
			expect(
				describeGlobalApiUse({ file: "core/src/jobs.ts", line: 3, api }),
			).toBe(description);
		},
	);
});

// Known uses outside the owners, each with the reason it stays for now.
const TOLERATED_USES: readonly Omit<GlobalApiUse, "line">[] = [];

function isTolerated(use: GlobalApiUse): boolean {
	return TOLERATED_USES.some(
		({ file, api }) => use.file === file && use.api === api,
	);
}

describe("the packages of this repository", () => {
	const packages = join(import.meta.dir, "..", "..");

	test("include the entry point of the instance, whose clock is found", async () => {
		const uses = await findGlobalApiUses(packages, {
			...GLOBAL_API_OWNERS,
			clock: [],
		});

		expect(uses).toContainEqual({
			file: "core/src/main.ts",
			line: expect.any(Number),
			api: "clock",
		});
	});

	test("use the environment, the clock, randomness and timers only in their owners", async () => {
		const uses = await findGlobalApiUses(packages, GLOBAL_API_OWNERS);

		expect(
			uses.filter((use) => !isTolerated(use)).map(describeGlobalApiUse),
		).toEqual([]);
	});

	test.each(TOLERATED_USES.map(({ file, api }) => [file, api] as const))(
		"still need the tolerated use in %s of the %s",
		async (file, api) => {
			const uses = await findGlobalApiUses(packages, GLOBAL_API_OWNERS);

			expect(uses).toContainEqual({ file, line: expect.any(Number), api });
		},
	);
});
