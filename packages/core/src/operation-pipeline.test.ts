import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	DATABASE_CAPABILITY,
	defineOperation,
	definePlugin,
	type OperationContext,
	OperationError,
	workspaceId,
} from "@workbench/sdk";
import { z } from "zod";
import type { PluginPackage } from "./kernel.ts";
import type { OperationResult } from "./operation-call.ts";
import {
	type OperationHarness,
	type OperationHarnessOptions,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

const entry = z.object({ id: z.string(), amount: z.number().int() });

const addEntry = defineOperation({
	name: "addEntry",
	kind: "mutation",
	target: "workspace",
	right: "acme/ledger.entry.add",
	input: z.object({ amount: z.number().int() }),
	output: entry,
	execute: async ({ amount }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${id}, ${ctx.workspace}, ${amount})`;
		if (amount === 0)
			throw new OperationError(
				"rejected",
				"zero_amount",
				"an entry needs an amount other than zero",
			);
		if (amount < 0) throw new Error("negative amount at /srv/ledger/entries");
		return { id, amount, internalNote: "dropped by the output schema" };
	},
});

const addDeclaredEntry = defineOperation({
	...addEntry,
	name: "addDeclaredEntry",
	errors: {
		zero_amount: {
			kind: "rejected",
			description: "the entry has the amount zero",
		},
	},
});

const addHalfDeclaredEntry = defineOperation({
	...addEntry,
	name: "addHalfDeclaredEntry",
	errors: {
		ledger_closed: { kind: "conflict", description: "the ledger is closed" },
	},
});

const addMiskindedEntry = defineOperation({
	...addEntry,
	name: "addMiskindedEntry",
	errors: {
		zero_amount: {
			kind: "conflict",
			description: "the entry has the amount zero",
		},
	},
});

const addMalformedEntry = {
	...addEntry,
	name: "addMalformedEntry",
	execute: async (input: { amount: number }, ctx: OperationContext) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${id}, ${ctx.workspace}, ${input.amount})`;
		return { id, amount: "a lot" };
	},
};

const listEntries = defineOperation({
	name: "listEntries",
	kind: "query",
	target: "workspace",
	right: "acme/ledger.entry.read",
	input: z.object({}),
	output: z.object({ entries: z.array(entry) }),
	execute: async (_input, ctx) => {
		const rows =
			await ctx.sql`SELECT id, amount FROM entries WHERE workspace_id = ${ctx.workspace} ORDER BY id`;
		return { entries: z.array(entry).parse(rows) };
	},
});

const addEntryWhileReading = defineOperation({
	...listEntries,
	name: "sneakEntry",
	execute: async (_input, ctx) => {
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${ctx.newId()}, ${ctx.workspace}, 1)`;
		return { entries: [] };
	},
});

const auditEntries = defineOperation({
	...listEntries,
	name: "auditEntries",
	input: {
		"~standard": {
			version: 1,
			vendor: "acme/ledger",
			validate: () => {
				throw new Error("the audit schema is broken");
			},
		},
	},
});

const purgeEntries = defineOperation({
	...addEntry,
	name: "purgeEntries",
	right: "acme/ledger.entry.purge",
	execute: async () => ({
		id: "00000000-0000-4000-8000-00000000ffff",
		amount: 0,
	}),
});

const OTHER_WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000eeee");

const addForeignEntry = defineOperation({
	...addEntry,
	name: "addForeignEntry",
	target: "object",
	execute: async ({ amount }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${id}, ${ctx.workspace}, ${amount})`;
		try {
			ctx.auth.requireAccess({ workspace: OTHER_WORKSPACE, holder: null });
		} catch (error) {
			if (!(error instanceof Error)) throw error;
		}
		return { id, amount };
	},
});

const addUncheckedEntry = defineOperation({
	...addEntry,
	name: "addUncheckedEntry",
	target: "object",
	execute: async ({ amount }, ctx) => {
		const id = ctx.newId();
		await ctx.sql`INSERT INTO entries (id, workspace_id, amount) VALUES (${id}, ${ctx.workspace}, ${amount})`;
		return { id, amount };
	},
});

const CLIENT_METHODS = [
	"unsafe",
	"begin",
	"savepoint",
	"commit",
	"rollback",
	"reserve",
	"file",
	"close",
] as const;

const STATEMENT_METHODS = ["cancel", "simple", "raw", "values"] as const;

const probeClient = defineOperation({
	...listEntries,
	name: "probeClient",
	output: z.object({
		clientMethods: z.array(z.string()),
		statementMethods: z.array(z.string()),
	}),
	execute: async (_input, ctx) => {
		const statement = ctx.sql`SELECT 1`;
		await statement;
		return {
			clientMethods: CLIENT_METHODS.filter(
				(method) => typeof Reflect.get(ctx.sql, method) === "function",
			),
			statementMethods: STATEMENT_METHODS.filter(
				(method) => typeof Reflect.get(statement, method) === "function",
			),
		};
	},
});

const ledger: PluginPackage = {
	packageName: "@workbench/plugin-ledger",
	pluginId: "acme/ledger",
	version: "1.0.0",
	loadDefinition: async () => ({
		...definePlugin({
			manifest: { name: "acme/ledger", capabilities: [DATABASE_CAPABILITY] },
		}),
		rights: [
			{ name: "acme/ledger.entry.add", defaultRoles: ["owner"] },
			{ name: "acme/ledger.entry.read", defaultRoles: ["owner"] },
			{ name: "acme/ledger.entry.purge", defaultRoles: [] },
		],
		operations: [
			addEntry,
			addDeclaredEntry,
			addHalfDeclaredEntry,
			addMiskindedEntry,
			addMalformedEntry,
			listEntries,
			addEntryWhileReading,
			auditEntries,
			probeClient,
			purgeEntries,
			addForeignEntry,
			addUncheckedEntry,
		],
	}),
	loadMigrations: async () => [
		{
			name: "0001_create_entries.sql",
			sql: "CREATE TABLE entries (id uuid PRIMARY KEY, workspace_id uuid NOT NULL, amount integer NOT NULL);",
		},
	],
};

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

function outputOf(result: OperationResult): z.infer<typeof entry> {
	if (!result.ok) throw new Error("the operation failed");
	return entry.parse(result.output);
}

describe("an actor calling an operation", () => {
	test("reads with a query what a mutation wrote", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: 42 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(listed).toEqual({
			ok: true,
			output: {
				entries: [{ id: outputOf(added).id, amount: 42 }],
			},
		});
	});

	test("receives only what the output schema maps", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: 7 },
		});

		expect(added).toEqual({
			ok: true,
			output: { id: expect.any(String), amount: 7 },
		});
	});

	test("is told invalid_input with the issues when the input does not match the schema", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: "a lot" },
		});

		expect(added).toEqual({
			ok: false,
			failure: {
				code: "invalid_input",
				kind: "invalid_input",
				detail: "the input does not match the input schema of the operation",
				issues: [{ path: ["amount"], message: expect.any(String) }],
			},
		});
	});

	test("finds nothing written by a mutation whose execute rejected the call", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: 0 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(added).toEqual({
			ok: false,
			failure: {
				code: "acme/ledger.zero_amount",
				kind: "rejected",
				detail: "an entry needs an amount other than zero",
				issues: [],
			},
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
	});

	test.each([
		["a code the operation does not declare", "addHalfDeclaredEntry"],
		["a declared code under another kind", "addMiskindedEntry"],
	])(
		"is told the error as before when execute throws %s, and the log warns of it",
		async (_case, operation) => {
			const harness = await startLedger();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);

			const added = await harness.call({
				actor: ALICE,
				workspace,
				operation: `acme/ledger.${operation}`,
				input: { amount: 0 },
			});

			expect(added).toEqual({
				ok: false,
				failure: {
					code: "acme/ledger.zero_amount",
					kind: "rejected",
					detail: "an entry needs an amount other than zero",
					issues: [],
				},
			});
			expect(
				harness.logEntries.filter(({ level }) => level === "warn"),
			).toEqual([
				expect.objectContaining({
					message: "operation answered an undeclared error",
					correlationId: "harness-call-1",
					operation: `acme/ledger.${operation}`,
					code: "acme/ledger.zero_amount",
					kind: "rejected",
				}),
			]);
		},
	);

	test.each([
		["declares the error it throws", "addDeclaredEntry"],
		["declares no errors at all", "addEntry"],
	])(
		"finds no warning in the log when the operation %s",
		async (_case, operation) => {
			const harness = await startLedger();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role: "owner" },
			]);

			const added = await harness.call({
				actor: ALICE,
				workspace,
				operation: `acme/ledger.${operation}`,
				input: { amount: 0 },
			});

			expect(added).toMatchObject({
				ok: false,
				failure: { code: "acme/ledger.zero_amount", kind: "rejected" },
			});
			expect(
				harness.logEntries.filter(({ level }) => level === "warn"),
			).toEqual([]);
		},
	);

	test("is told internal_error without internals when execute throws unexpectedly, and the log has the details", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: -5 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(added).toEqual({
			ok: false,
			failure: {
				code: "internal_error",
				kind: "internal",
				detail: "the operation failed for an internal reason",
				issues: [],
			},
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "operation failed",
				correlationId: "harness-call-1",
				operation: "acme/ledger.addEntry",
				reason: "execute_threw",
				error: expect.objectContaining({
					name: "Error",
					message: "negative amount at /srv/ledger/entries",
				}),
			}),
		);
	});

	test("is told internal_error when the pipeline fails outside execute, and the log tells it apart from a throwing execute", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const audited = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.auditEntries",
			input: {},
		});

		expect(audited).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "operation failed",
				operation: "acme/ledger.auditEntries",
				reason: "pipeline_failed",
				error: expect.objectContaining({
					message: "the audit schema is broken",
				}),
			}),
		);
	});

	test("is told internal_error and finds nothing written when execute returns an output the schema rejects", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addMalformedEntry",
			input: { amount: 5 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(added).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				operation: "acme/ledger.addMalformedEntry",
				reason: "invalid_output",
			}),
		);
	});

	test("cannot write from a query", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const sneaked = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.sneakEntry",
			input: {},
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(sneaked).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				operation: "acme/ledger.sneakEntry",
				reason: "execute_threw",
			}),
		);
	});

	test("hands execute no method of the database client beyond a statement as tagged template", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const probed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.probeClient",
			input: {},
		});

		expect(probed).toEqual({
			ok: true,
			output: { clientMethods: [], statementMethods: [] },
		});
	});

	test("is told unknown_operation for a name no active plugin registered", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const called = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.closeBooks",
			input: {},
		});

		expect(called).toEqual({
			ok: false,
			failure: {
				code: "unknown_operation",
				kind: "not_found",
				detail: 'no operation is named "acme/ledger.closeBooks"',
				issues: [],
			},
		});
	});

	test.each([
		["that does not exist", "00000000-0000-4000-8000-0000000000ff"],
		["whose id is no UUID", "accounts"],
	])("is told workspace_not_found for a workspace %s", async (_case, id) => {
		const harness = await startLedger();

		const called = await harness.call({
			actor: ALICE,
			workspace: id,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(called).toEqual({
			ok: false,
			failure: {
				code: "workspace_not_found",
				kind: "not_found",
				detail: "the workspace does not exist",
				issues: [],
			},
		});
	});
});

describe("the right of an operation", () => {
	test.each(["owner", "editor", "viewer"] as const)(
		"is granted to no %s when the plugin maps it to no role",
		async (role) => {
			const harness = await startLedger();
			const workspace = await harness.createWorkspace("Accounts", [
				{ actor: ALICE, role },
			]);

			const purged = await harness.call({
				actor: ALICE,
				workspace,
				operation: "acme/ledger.purgeEntries",
				input: { amount: 1 },
			});

			expect(purged).toEqual({
				ok: false,
				failure: {
					code: "missing_right",
					kind: "forbidden",
					detail:
						"the role of the actor in the workspace does not grant the right of the operation",
					issues: [],
				},
			});
		},
	);

	test("is checked before the input, so a non-member learns nothing from an invalid input", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", []);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addEntry",
			input: { amount: "a lot" },
		});

		expect(added).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "workspace_not_found" }),
		});
	});
});

describe("a denial raised through ctx.auth", () => {
	test("fails the call and is audited even when execute catches it", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addForeignEntry",
			input: { amount: 5 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});
		const audited = await harness.call({
			actor: ALICE,
			workspace,
			operation: "core.listAuditEntries",
			input: { limit: 10, cursor: null },
		});

		expect(added).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "object_not_found" }),
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
		expect(audited).toEqual({
			ok: true,
			output: {
				entries: [
					expect.objectContaining({
						operation: "acme/ledger.addForeignEntry",
						result: "denied",
					}),
				],
				nextCursor: null,
			},
		});
	});
});

describe("an operation on an object", () => {
	test("fails as an internal error and writes nothing when execute never asks ctx.auth for access", async () => {
		const harness = await startLedger();
		const workspace = await harness.createWorkspace("Accounts", [
			{ actor: ALICE, role: "owner" },
		]);

		const added = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.addUncheckedEntry",
			input: { amount: 5 },
		});
		const listed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/ledger.listEntries",
			input: {},
		});

		expect(added).toEqual({
			ok: false,
			failure: expect.objectContaining({ code: "internal_error" }),
		});
		expect(listed).toEqual({ ok: true, output: { entries: [] } });
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				level: "error",
				message: "operation failed",
				operation: "acme/ledger.addUncheckedEntry",
				reason: "object_access_unchecked",
			}),
		);
	});
});
