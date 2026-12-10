import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type OperationResult,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = [
	"core.listPersonalSecrets",
	"core.setPersonalSecret",
	"core.removePersonalSecret",
];

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const FORGE_TOKEN = "ghp_alice-forge-token";

const MAX_SECRETS_OF_AN_ACTOR = 100;

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

type Clock = { now: Date };

const CONCURRENT_CALLS = 10;

async function startInstance(
	clock: Clock = { now: new Date("2026-12-01T08:00:00.000Z") },
	connections = 1,
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [],
		now: () => clock.now,
		connections,
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

function setPersonalSecret(
	harness: OperationHarness,
	actor: Actor,
	name: string,
	value: string,
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.setPersonalSecret",
		input: { name, value },
	});
}

function removePersonalSecret(
	harness: OperationHarness,
	actor: Actor,
	name: string,
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.removePersonalSecret",
		input: { name },
	});
}

async function listPersonalSecrets(
	harness: OperationHarness,
	actor: Actor,
): Promise<unknown> {
	const result = await harness.call({
		actor,
		workspace: null,
		operation: "core.listPersonalSecrets",
		input: {},
	});
	if (!result.ok) throw new Error(`listing failed: ${result.failure.code}`);
	return result.output;
}

describe("the personal secrets of an actor", () => {
	test("are none before the actor keeps one", async () => {
		const harness = await startInstance();

		expect(await listPersonalSecrets(harness, ALICE)).toEqual({ secrets: [] });
	});

	test("answer keeping one with its name and scope, never its value", async () => {
		const harness = await startInstance();

		const result = await setPersonalSecret(
			harness,
			ALICE,
			"forge.token",
			FORGE_TOKEN,
		);

		expect(result).toEqual({
			ok: true,
			output: {
				name: "forge.token",
				scope: "user",
				updatedAt: "2026-12-01T08:00:00.000Z",
			},
		});
	});

	test("name each secret the user keeps in the scope user, sorted by name, never its value", async () => {
		const harness = await startInstance();
		await setPersonalSecret(harness, ALICE, "forge.token", FORGE_TOKEN);
		await setPersonalSecret(harness, ALICE, "ci.token", "ci-secret-value");

		const listed = await listPersonalSecrets(harness, ALICE);

		expect(listed).toEqual({
			secrets: [
				{
					name: "ci.token",
					scope: "user",
					createdAt: "2026-12-01T08:00:00.000Z",
					updatedAt: "2026-12-01T08:00:00.000Z",
				},
				{
					name: "forge.token",
					scope: "user",
					createdAt: "2026-12-01T08:00:00.000Z",
					updatedAt: "2026-12-01T08:00:00.000Z",
				},
			],
		});
	});

	test("belong to that actor only", async () => {
		const harness = await startInstance();
		await setPersonalSecret(harness, ALICE, "forge.token", FORGE_TOKEN);

		expect(await listPersonalSecrets(harness, BOB)).toEqual({ secrets: [] });
	});

	test("keep their creation when the actor replaces the value under the name", async () => {
		const clock = { now: new Date("2026-12-01T08:00:00.000Z") };
		const harness = await startInstance(clock);
		await setPersonalSecret(harness, ALICE, "forge.token", FORGE_TOKEN);
		clock.now = new Date("2026-12-02T08:00:00.000Z");
		await setPersonalSecret(harness, ALICE, "forge.token", "ghp_rotated");

		expect(await listPersonalSecrets(harness, ALICE)).toEqual({
			secrets: [
				{
					name: "forge.token",
					scope: "user",
					createdAt: "2026-12-01T08:00:00.000Z",
					updatedAt: "2026-12-02T08:00:00.000Z",
				},
			],
		});
	});

	test("lose the one the actor removes, and removing it again succeeds", async () => {
		const harness = await startInstance();
		await setPersonalSecret(harness, ALICE, "forge.token", FORGE_TOKEN);
		await removePersonalSecret(harness, ALICE, "forge.token");

		const again = await removePersonalSecret(harness, ALICE, "forge.token");

		expect(again).toEqual({ ok: true, output: { name: "forge.token" } });
		expect(await listPersonalSecrets(harness, ALICE)).toEqual({ secrets: [] });
	});

	test("keep another actor's secret of the same name when one removes theirs", async () => {
		const harness = await startInstance();
		await setPersonalSecret(harness, ALICE, "forge.token", FORGE_TOKEN);
		await setPersonalSecret(harness, BOB, "forge.token", "ghp_bob");

		await removePersonalSecret(harness, BOB, "forge.token");

		expect(await listPersonalSecrets(harness, ALICE)).toMatchObject({
			secrets: [{ name: "forge.token" }],
		});
	});

	test.each([
		["a name with a space", "forge token", FORGE_TOKEN],
		["a name with an upper-case letter", "Forge.token", FORGE_TOKEN],
		["a name of 101 characters", `f${"o".repeat(100)}`, FORGE_TOKEN],
		["an empty value", "forge.token", ""],
		["a value of 16385 characters", "forge.token", "x".repeat(16_385)],
		["a value with a lone surrogate", "forge.token", "ghp_\ud800"],
	])("reject %s as invalid input", async (_case, name, value) => {
		const harness = await startInstance();

		const result = await setPersonalSecret(harness, ALICE, name, value);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
	});

	test("reject a value that is too long without echoing it", async () => {
		const harness = await startInstance();
		const value = `ghp_${"x".repeat(16_381)}`;

		const result = await setPersonalSecret(
			harness,
			ALICE,
			"forge.token",
			value,
		);

		expect(JSON.stringify(result)).not.toContain("ghp_");
	});

	test.each([
		["an invalid name", "Forge token", FORGE_TOKEN],
		[
			"a value that is too long",
			"forge.token",
			`${FORGE_TOKEN}${"x".repeat(16_385)}`,
		],
		["a value with a lone surrogate", "forge.token", `${FORGE_TOKEN}\ud800`],
	])(
		"leave no plaintext in the answer or the log when %s is rejected",
		async (_case, name, value) => {
			const harness = await startInstance();

			const result = await setPersonalSecret(harness, ALICE, name, value);

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "invalid_input" },
			});
			expect(JSON.stringify([result, harness.logEntries])).not.toContain(
				FORGE_TOKEN,
			);
		},
	);

	test("are at most 100 per actor", async () => {
		const harness = await startInstance();
		for (let index = 0; index < MAX_SECRETS_OF_AN_ACTOR; index += 1)
			await setPersonalSecret(harness, ALICE, `secret-${index}`, "value");

		const result = await setPersonalSecret(harness, ALICE, "one-more", "value");

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.too_many_secrets", kind: "rejected" },
		});
	});

	test("still take a new value under a name the actor keeps at the limit", async () => {
		const harness = await startInstance();
		for (let index = 0; index < MAX_SECRETS_OF_AN_ACTOR; index += 1)
			await setPersonalSecret(harness, ALICE, `secret-${index}`, "value");

		const result = await setPersonalSecret(harness, ALICE, "secret-0", "new");

		expect(result.ok).toBe(true);
	});

	test("stay at most 100 when the actor keeps several at once", async () => {
		const harness = await startInstance(
			{ now: new Date("2026-12-01T08:00:00.000Z") },
			CONCURRENT_CALLS,
		);
		for (let index = 0; index < MAX_SECRETS_OF_AN_ACTOR - 1; index += 1)
			await setPersonalSecret(harness, ALICE, `secret-${index}`, "value");

		const results = await Promise.all(
			Array.from({ length: CONCURRENT_CALLS }, (_, index) =>
				setPersonalSecret(harness, ALICE, `concurrent-${index}`, "value"),
			),
		);

		expect(results.filter((result) => result.ok)).toHaveLength(1);
	});
});
