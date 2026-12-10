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
	"core.listShortcuts",
	"core.setShortcut",
	"core.clearShortcut",
];

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

const CONCURRENT_CALLS = 10;

async function startInstance(connections = 1): Promise<OperationHarness> {
	const harness = await startOperationHarness({ plugins: [], connections });
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

function setShortcut(
	harness: OperationHarness,
	actor: Actor,
	command: string,
	shortcut: string | null,
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.setShortcut",
		input: { command, shortcut },
	});
}

function clearShortcut(
	harness: OperationHarness,
	actor: Actor,
	command: string,
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace: null,
		operation: "core.clearShortcut",
		input: { command },
	});
}

async function giveCommandsAShortcutOfNone(
	harness: OperationHarness,
	actor: Actor,
	commands: number,
): Promise<void> {
	await harness.sql`
		INSERT INTO core.shortcuts (actor_kind, actor_id, command, shortcut, set_at)
		SELECT ${actor.kind}, ${actor.id}, 'acme/many.command' || index, NULL,
			'2026-11-26T08:00:00Z'
		FROM generate_series(0, ${commands - 1}) AS index`;
}

async function listShortcuts(
	harness: OperationHarness,
	actor: Actor,
): Promise<unknown> {
	const result = await harness.call({
		actor,
		workspace: null,
		operation: "core.listShortcuts",
		input: {},
	});
	if (!result.ok) throw new Error(`listing failed: ${result.failure.code}`);
	return result.output;
}

describe("the personal shortcuts of an actor", () => {
	test("are none before the actor chooses one", async () => {
		const harness = await startInstance();

		expect(await listShortcuts(harness, ALICE)).toEqual({ shortcuts: [] });
	});

	test("name each command the actor gave a shortcut of their own, sorted by command", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.showSummary",
			"Alt+Shift+S",
		);
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		expect(await listShortcuts(harness, ALICE)).toEqual({
			shortcuts: [
				{ command: "workbench/reference.createNote", shortcut: "Ctrl+Alt+J" },
				{ command: "workbench/reference.showSummary", shortcut: "Alt+Shift+S" },
			],
		});
	});

	test("apply to that actor only", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		expect(await listShortcuts(harness, BOB)).toEqual({ shortcuts: [] });
	});

	test("replace the shortcut the actor chose for the command before", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		const result = await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+K",
		);

		expect(result).toEqual({
			ok: true,
			output: {
				command: "workbench/reference.createNote",
				shortcut: "Ctrl+Alt+K",
			},
		});
		expect(await listShortcuts(harness, ALICE)).toEqual({
			shortcuts: [
				{ command: "workbench/reference.createNote", shortcut: "Ctrl+Alt+K" },
			],
		});
	});

	test("hold none for a command whose shortcut the actor removed", async () => {
		const harness = await startInstance();

		await setShortcut(harness, ALICE, "workbench/reference.createNote", null);

		expect(await listShortcuts(harness, ALICE)).toEqual({
			shortcuts: [
				{ command: "workbench/reference.createNote", shortcut: null },
			],
		});
	});

	test("leave the command to its default once cleared", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		const result = await clearShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
		);

		expect(result).toEqual({
			ok: true,
			output: { command: "workbench/reference.createNote" },
		});
		expect(await listShortcuts(harness, ALICE)).toEqual({ shortcuts: [] });
	});

	test("refuse a shortcut another command of the actor has, and keep both", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			ALICE,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		const result = await setShortcut(
			harness,
			ALICE,
			"workbench/reference.showSummary",
			"Ctrl+Alt+J",
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.shortcut_taken", kind: "conflict" },
		});
		expect(await listShortcuts(harness, ALICE)).toEqual({
			shortcuts: [
				{ command: "workbench/reference.createNote", shortcut: "Ctrl+Alt+J" },
			],
		});
	});

	test("refuse the shortcut that opens the command palette", async () => {
		const harness = await startInstance();

		const result = await setShortcut(
			harness,
			ALICE,
			"workbench/reference.showSummary",
			"Ctrl+K",
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.shortcut_reserved", kind: "rejected" },
		});
		expect(await listShortcuts(harness, ALICE)).toEqual({ shortcuts: [] });
	});

	test("take a shortcut another actor has for another command", async () => {
		const harness = await startInstance();
		await setShortcut(
			harness,
			BOB,
			"workbench/reference.createNote",
			"Ctrl+Alt+J",
		);

		const result = await setShortcut(
			harness,
			ALICE,
			"workbench/reference.showSummary",
			"Ctrl+Alt+J",
		);

		expect(result.ok).toBe(true);
	});

	test.each([
		["a shortcut typing would trigger", "workbench/reference.createNote", "J"],
		[
			"a shortcut out of its canonical order",
			"workbench/reference.createNote",
			"Alt+Ctrl+J",
		],
		["a command not named <plugin>.<id>", "createNote", "Ctrl+Alt+J"],
		["a command with a blank", "workbench/reference.create note", "Ctrl+Alt+J"],
	])("refuse %s as invalid input", async (_case, command, shortcut) => {
		const harness = await startInstance();

		const result = await setShortcut(harness, ALICE, command, shortcut);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
	});

	test("refuse a shortcut beyond the 500th command of the actor", async () => {
		const harness = await startInstance();
		await giveCommandsAShortcutOfNone(harness, ALICE, 500);

		const result = await setShortcut(harness, ALICE, "acme/many.oneMore", null);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.too_many_shortcuts", kind: "rejected" },
		});
	});

	test("change the shortcut of a command the actor already has at the 500th command", async () => {
		const harness = await startInstance();
		await giveCommandsAShortcutOfNone(harness, ALICE, 500);

		const result = await setShortcut(
			harness,
			ALICE,
			"acme/many.command7",
			"Ctrl+Alt+J",
		);

		expect(result).toMatchObject({ ok: true });
		expect(await listShortcuts(harness, ALICE)).toMatchObject({
			shortcuts: expect.arrayContaining([
				{ command: "acme/many.command7", shortcut: "Ctrl+Alt+J" },
			]),
		});
	});
});

function failureCodes(results: readonly OperationResult[]): readonly string[] {
	return results
		.map((result) => (result.ok ? "ok" : result.failure.code))
		.toSorted();
}

describe("the personal shortcuts of an actor under concurrent changes", () => {
	test("go to one command when several take the same shortcut at once, refusing the others as taken", async () => {
		const harness = await startInstance(CONCURRENT_CALLS);

		const results = await Promise.all(
			Array.from({ length: CONCURRENT_CALLS }, (_, index) =>
				setShortcut(harness, ALICE, `acme/many.command${index}`, "Ctrl+Alt+J"),
			),
		);

		expect(failureCodes(results)).toEqual([
			...Array<string>(CONCURRENT_CALLS - 1).fill("core.shortcut_taken"),
			"ok",
		]);
	});

	test("stay at most 500 when several commands get one at once", async () => {
		const harness = await startInstance(CONCURRENT_CALLS);
		const free = CONCURRENT_CALLS / 2;
		await giveCommandsAShortcutOfNone(harness, ALICE, 500 - free);

		const results = await Promise.all(
			Array.from({ length: CONCURRENT_CALLS }, (_, index) =>
				setShortcut(harness, ALICE, `acme/more.command${index}`, null),
			),
		);

		expect(failureCodes(results)).toEqual([
			...Array<string>(free).fill("core.too_many_shortcuts"),
			...Array<string>(free).fill("ok"),
		]);
	});
});
