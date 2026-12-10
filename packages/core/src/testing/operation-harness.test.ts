import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	definePlugin,
	eventSubscriptionCapability,
} from "@workbench/sdk";
import { SQL } from "bun";
import { z } from "zod";
import {
	type OperationHarness,
	type OperationHarnessOptions,
	type PluginPackage,
	startOperationHarness,
	UnknownHarnessUserError,
} from "./operation-harness.ts";
import { TEST_DATABASE_URL } from "./postgres.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const AGENT: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000a6e17"),
};

const describeCall = defineOperation({
	name: "describeCall",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({
		actor: z.object({ kind: z.string(), id: z.string() }),
		workspace: z.string(),
		now: z.string(),
		ids: z.array(z.string()),
		random: z.number(),
	}),
	execute: async (_input, ctx) => ({
		actor: ctx.actor,
		workspace: ctx.workspace,
		now: ctx.now().toISOString(),
		ids: [ctx.newId(), ctx.newId()],
		random: ctx.random(),
	}),
});

const drawId = defineOperation({
	name: "drawId",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({}),
	output: z.object({ id: z.string() }),
	execute: async (_input, ctx) => ({ id: ctx.newId() }),
});

const nameDatabase = defineOperation({
	name: "nameDatabase",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ name: z.string() }),
	execute: async (_input, ctx) => {
		const [row] = await ctx.sql`SELECT current_database() AS name`;
		return z.object({ name: z.string() }).parse(row);
	},
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({ manifest: { name: "acme/ledger" } }),
		rights: [
			{ name: "acme/ledger.entry.add", defaultRoles: ["owner"] },
			{ name: "acme/ledger.entry.read", defaultRoles: ["owner"] },
		],
		operations: [describeCall, drawId, nameDatabase],
	}),
};

const idDrawn = defineEvent({
	plugin: "acme/journal",
	name: "IdDrawn",
	version: 1,
	payload: z.object({ id: z.string() }),
});

function followingUpOnDrawnIds(drawn: string[]): PluginPackage[] {
	const drawIdLater = defineJob({
		name: "drawIdLater",
		payload: z.object({}),
		maxAttempts: 1,
		run: async (_job, ctx) => {
			drawn.push(ctx.newId());
		},
	});
	const drawIdAndFollowUp = defineOperation({
		name: "drawIdAndFollowUp",
		kind: "mutation",
		target: "workspace",
		right: "acme/journal.entry.add",
		input: z.object({}),
		output: z.object({ id: z.string() }),
		execute: async (_input, ctx) => {
			const id = ctx.newId();
			await ctx.publish(idDrawn, { id });
			await ctx.enqueue(drawIdLater, {});
			return { id };
		},
	});
	return [
		{
			packageName: "@workbench/plugin-journal",
			pluginId: "acme/journal",
			version: "1.0.0",
			loadDefinition: async () => ({
				...definePlugin({ manifest: { name: "acme/journal" } }),
				rights: [{ name: "acme/journal.entry.add", defaultRoles: ["owner"] }],
				operations: [drawIdAndFollowUp],
				events: [idDrawn],
				jobs: [drawIdLater],
			}),
		},
		{
			packageName: "@workbench/plugin-tally",
			pluginId: "acme/tally",
			version: "1.0.0",
			loadDefinition: async () =>
				definePlugin({
					manifest: {
						name: "acme/tally",
						capabilities: [eventSubscriptionCapability(idDrawn)],
					},
					subscriptions: [
						defineEventSubscription({
							event: idDrawn,
							handle: async (_event, ctx) => {
								drawn.push(ctx.newId());
							},
						}),
					],
				}),
		},
	];
}

const unstoppable: PluginPackage = {
	packageName: "@workbench/plugin-unstoppable",
	pluginId: "acme/unstoppable",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/unstoppable" },
			deactivate: () => {
				throw new Error("cannot stop");
			},
		}),
};

async function databaseOf(harness: OperationHarness): Promise<string> {
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const named = await harness.call({
		actor: ALICE,
		workspace: await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]),
		operation: "acme/ledger.nameDatabase",
		input: {},
	});
	return z
		.object({ ok: z.literal(true), output: z.object({ name: z.string() }) })
		.parse(named).output.name;
}

async function existingDatabasesNamed(name: string): Promise<unknown[]> {
	const admin = new SQL(TEST_DATABASE_URL, { max: 1 });
	try {
		return await admin`SELECT datname FROM pg_database WHERE datname = ${name}`;
	} finally {
		await admin.close();
	}
}

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startLedger(
	options: Omit<OperationHarnessOptions, "plugins"> = {},
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		...options,
		plugins: [ledger],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return harness;
}

describe("the operation harness", () => {
	test("has a database of its own while it runs and drops it when stopped", async () => {
		const harness = await startOperationHarness({ plugins: [ledger] });
		const database = await databaseOf(harness);
		const whileRunning = await existingDatabasesNamed(database);

		await harness.stop();

		expect(whileRunning).toEqual([{ datname: database }]);
		expect(await existingDatabasesNamed(database)).toEqual([]);
	});

	test("drops its database when stopped although a plugin fails to deactivate, and logs the failure", async () => {
		const harness = await startOperationHarness({
			plugins: [ledger, unstoppable],
		});
		const database = await databaseOf(harness);

		await harness.stop();

		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "plugin failed to deactivate",
				plugin: "acme/unstoppable",
			}),
		);
		expect(await existingDatabasesNamed(database)).toEqual([]);
	});

	test("gives the operation a fixed clock, sequential ids and a fixed random number by default", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const described = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.describeCall",
			input: {},
		});

		expect<string>(workspace).toBe("00000000-0000-4000-8000-000000000001");
		expect(described).toEqual({
			ok: true,
			output: {
				actor: { kind: "user", id: "00000000-0000-4000-f000-00000000a11c" },
				workspace: "00000000-0000-4000-8000-000000000001",
				now: "2026-11-26T08:00:00.000Z",
				ids: [
					"00000000-0000-4000-8000-000000000002",
					"00000000-0000-4000-8000-000000000003",
				],
				random: 0.5,
			},
		});
	});

	test("gives the operation the clock, ids and random numbers a test passes", async () => {
		const ids = [
			"11111111-1111-4111-8111-111111111111",
			"22222222-2222-4222-8222-222222222222",
			"33333333-3333-4333-8333-333333333333",
		];
		const harness = await startLedger({
			now: () => new Date("2030-01-02T03:04:05.000Z"),
			newId: () => ids.shift() ?? "exhausted",
			random: () => 0.25,
		});
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: AGENT, role: "owner" },
		]);

		const described = await harness.call({
			actor: AGENT,
			workspace,
			operation: "acme/ledger.describeCall",
			input: {},
		});

		expect(described).toEqual({
			ok: true,
			output: {
				actor: AGENT,
				workspace: "11111111-1111-4111-8111-111111111111",
				now: "2030-01-02T03:04:05.000Z",
				ids: [
					"22222222-2222-4222-8222-222222222222",
					"33333333-3333-4333-8333-333333333333",
				],
				random: 0.25,
			},
		});
	});

	test("draws the ids of audit entries from a sequence of their own, so a mutation does not shift the ids of the next operation", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		const call = {
			actor: ALICE,
			workspace,
			operation: "acme/ledger.drawId",
			input: {},
		};

		const first = await harness.call(call);
		const second = await harness.call(call);
		const audit = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listAuditEntries",
			input: { limit: 10, cursor: null },
		});

		expect([first, second]).toEqual([
			{ ok: true, output: { id: "00000000-0000-4000-8000-000000000002" } },
			{ ok: true, output: { id: "00000000-0000-4000-8000-000000000003" } },
		]);
		expect(audit).toEqual({
			ok: true,
			output: {
				entries: [
					expect.objectContaining({
						id: "00000000-0000-4000-a000-000000000002",
					}),
					expect.objectContaining({
						id: "00000000-0000-4000-a000-000000000001",
					}),
				],
				nextCursor: null,
			},
		});
	});

	test.each([
		[
			"delivering events",
			(harness: OperationHarness) => harness.deliverEvents(),
		],
		["running jobs", (harness: OperationHarness) => harness.runJobs()],
	])(
		"draws the ids of %s from a sequence of their own, so it does not shift the ids of the next operation",
		async (_followUp, followUp) => {
			const drawn: string[] = [];
			const harness = await startOperationHarness({
				plugins: [ledger, ...followingUpOnDrawnIds(drawn)],
			});
			harnesses.push(harness);
			await harness.createUser({ id: ALICE.id, name: "alice" });
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);
			const first = await harness.call({
				actor: ALICE,
				workspace,
				operation: "acme/journal.drawIdAndFollowUp",
				input: {},
			});
			await followUp(harness);

			const second = await harness.call({
				actor: ALICE,
				workspace,
				operation: "acme/ledger.drawId",
				input: {},
			});

			expect(drawn).toHaveLength(1);
			expect([first, second]).toEqual([
				{ ok: true, output: { id: "00000000-0000-4000-8000-000000000002" } },
				{ ok: true, output: { id: "00000000-0000-4000-8000-000000000003" } },
			]);
		},
	);

	test.each([
		["an id that is no UUID", "alice"],
		["a UUID that names no user", "00000000-0000-4000-f000-00000000ffff"],
	])(
		"refuses to make a user with %s a member, as core.grantMembership does",
		async (_case, id) => {
			const harness = await startLedger();

			const created = harness.createWorkspace("Accounts", [
				{ actor: { kind: "user", id }, role: "owner" },
			]);

			await expect(created).rejects.toThrow(new UnknownHarnessUserError(id));
		},
	);

	test("gives audit entries the ids a test passes", async () => {
		const ids = [
			"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		];
		const harness = await startLedger({
			newAuditEntryId: () => ids.shift() ?? "exhausted",
		});
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);
		await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.drawId",
			input: {},
		});

		const audit = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listAuditEntries",
			input: { limit: 10, cursor: null },
		});

		expect(audit).toEqual({
			ok: true,
			output: {
				entries: [
					expect.objectContaining({
						id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					}),
				],
				nextCursor: null,
			},
		});
	});
});

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-000000000b0b"),
};

const postEntry = defineOperation({
	name: "postEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/posting.entry.post",
	input: z.object({ entry: z.string() }),
	output: z.object({ posted: z.boolean() }),
	execute: async ({ entry }, ctx) => {
		await ctx.realtime.publish("entries", { entry });
		return { posted: true };
	},
});

const ENTRY_OBJECT = {
	plugin: "acme/posting",
	type: "entry",
	id: "rent",
} as const;

const readPresence = defineOperation({
	name: "readPresence",
	kind: "query",
	target: "workspace",
	right: "acme/posting.entry.post",
	input: z.object({}),
	output: z.object({
		present: z
			.array(
				z.object({
					actor: z.object({ kind: z.string(), id: z.string() }),
					cursor: z.unknown(),
					selection: z.unknown(),
				}),
			)
			.readonly(),
	}),
	execute: async (_input, ctx) => ({
		present: await ctx.realtime.presence(ENTRY_OBJECT),
	}),
});

const posting: PluginPackage = {
	packageName: "@workbench/plugin-posting",
	pluginId: "acme/posting",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({ manifest: { name: "acme/posting" } }),
		rights: [{ name: "acme/posting.entry.post", defaultRoles: ["owner"] }],
		operations: [postEntry, readPresence],
	}),
};

describe("the clients of the operation harness", () => {
	test("each receive the message a mutation publishes on a channel they subscribed to", async () => {
		const harness = await startOperationHarness({ plugins: [posting] });
		harnesses.push(harness);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		await harness.createUser({ id: BOB.id, name: "bob" });
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		const alice = harness.connectClient(ALICE);
		const bob = harness.connectClient(BOB);
		await alice.subscribe(workspace, "acme/posting.entries");
		await bob.subscribe(workspace, "acme/posting.entries");

		await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/posting.postEntry",
			input: { entry: "rent" },
		});

		const message = {
			type: "message" as const,
			workspace,
			channel: "acme/posting.entries",
			payload: { entry: "rent" },
		};
		expect([await alice.next(), await bob.next()]).toEqual([message, message]);
	});

	test("show their presence in an object to an operation through ctx.realtime", async () => {
		const harness = await startOperationHarness({ plugins: [posting] });
		harnesses.push(harness);
		await harness.createUser({ id: ALICE.id, name: "alice" });
		const workspace = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const alice = harness.connectClient(ALICE);
		await alice.enter(workspace, ENTRY_OBJECT, {
			cursor: 7,
			selection: [7, 9],
		});

		const result = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/posting.readPresence",
			input: {},
		});

		expect(result).toEqual({
			ok: true,
			output: { present: [{ actor: ALICE, cursor: 7, selection: [7, 9] }] },
		});
	});
});
