import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineOperation,
	definePlugin,
	defineRight,
	OperationError,
} from "@workbench/sdk";
import { z } from "zod";
import type { OperationResult } from "./operation-call.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = ["core.searchObjects"];

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const UNKNOWN_WORKSPACE = "00000000-0000-4000-8000-0000000000ff";

const book = z.object({ id: z.string(), title: z.string() });

function bookPlugin(name: string): PluginPackage {
	const bookWrite = defineRight({
		name: `${name}.book.write`,
		defaultRoles: ["owner", "editor"],
	});
	const bookRead = defineRight({
		name: `${name}.book.read`,
		defaultRoles: ["owner", "editor", "viewer"],
	});
	return {
		packageName: `@workbench/plugin-${name}`,
		pluginId: name,
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name },
				rights: [bookWrite, bookRead],
				operations: [
					defineOperation({
						name: "shelveBooks",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ books: z.array(book) }),
						output: z.object({}),
						execute: async ({ books }, ctx) => {
							await ctx.objects.register(
								books.map(({ id, title }) => ({ type: "book", id, title })),
							);
							return {};
						},
					}),
					defineOperation({
						name: "removeBooks",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ ids: z.array(z.string()) }),
						output: z.object({}),
						execute: async ({ ids }, ctx) => {
							await ctx.objects.unregister(
								ids.map((id) => ({ type: "book", id })),
							);
							return {};
						},
					}),
					defineOperation({
						name: "shelveBooksOnAFullShelf",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ books: z.array(book) }),
						output: z.object({}),
						execute: async ({ books }, ctx) => {
							await ctx.objects.register(
								books.map(({ id, title }) => ({ type: "book", id, title })),
							);
							throw new OperationError(
								"rejected",
								"shelf_full",
								"the shelf is full",
							);
						},
					}),
					defineOperation({
						name: "browseBooks",
						kind: "query",
						target: "workspace",
						right: bookRead.name,
						input: z.object({ books: z.array(book) }),
						output: z.object({}),
						execute: async ({ books }, ctx) => {
							await ctx.objects.register(
								books.map(({ id, title }) => ({ type: "book", id, title })),
							);
							return {};
						},
					}),
				],
			}),
	};
}

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [bookPlugin("acme/library"), bookPlugin("acme/archive")],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	await harness.createUser({ id: BOB.id, name: "bob" });
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
}

async function succeeded(
	result: Promise<OperationResult>,
): Promise<OperationResult> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(
			`the call failed with ${settled.failure.code}: ${settled.failure.detail}`,
		);
	return settled;
}

function shelve(
	harness: OperationHarness,
	workspace: string,
	books: readonly z.infer<typeof book>[],
	plugin = "acme/library",
): Promise<OperationResult> {
	return harness.call({
		actor: ALICE,
		workspace,
		operation: `${plugin}.shelveBooks`,
		input: { books },
	});
}

function search(
	harness: OperationHarness,
	{
		actor,
		workspace,
		query,
		limit = 10,
		cursor = null,
	}: {
		readonly actor: Actor;
		readonly workspace: string;
		readonly query: string;
		readonly limit?: number;
		readonly cursor?: string | null;
	},
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace,
		operation: "core.searchObjects",
		input: { query, limit, cursor },
	});
}

function found(
	...objects: readonly {
		readonly plugin?: string;
		readonly id: string;
		readonly title: string;
	}[]
): OperationResult {
	return {
		ok: true,
		output: {
			objects: objects.map(({ plugin = "acme/library", id, title }) => ({
				plugin,
				type: "book",
				id,
				title,
			})),
			nextCursor: null,
		},
	};
}

function nextCursorOf(result: OperationResult): string {
	if (!result.ok) throw new Error(`the search failed: ${result.failure.code}`);
	return z.object({ nextCursor: z.string() }).parse(result.output).nextCursor;
}

describe("searching the object register", () => {
	test("finds an object a plugin registered, for every member, by the start of its title in any case", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		await succeeded(
			shelve(harness, workspace, [
				{ id: "dune", title: "Dune" },
				{ id: "emma", title: "Emma" },
			]),
		);

		const result = await search(harness, {
			actor: BOB,
			workspace,
			query: "du",
		});

		expect(result).toEqual(found({ id: "dune", title: "Dune" }));
	});
});

describe("the object register for actors without membership", () => {
	test("answers a non-member exactly as for a workspace that does not exist", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [{ id: "dune", title: "Dune" }]),
		);

		const refused = await search(harness, {
			actor: BOB,
			workspace,
			query: "Dune",
		});
		const unknown = await search(harness, {
			actor: BOB,
			workspace: UNKNOWN_WORKSPACE,
			query: "Dune",
		});

		expect(refused).toEqual({
			ok: false,
			failure: {
				code: "workspace_not_found",
				kind: "not_found",
				detail: expect.any(String),
				issues: [],
			},
		});
		expect(unknown).toEqual(refused);
	});

	test("finds no object of another workspace from a workspace the actor is a member of", async () => {
		const harness = await startInstance();
		const own = await harness.createWorkspace("Own", [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "owner" },
		]);
		const foreign = await harness.createWorkspace("Foreign", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(shelve(harness, foreign, [{ id: "dune", title: "Dune" }]));

		const result = await search(harness, {
			actor: BOB,
			workspace: own,
			query: "Dune",
		});

		expect(result).toEqual(found());
	});
});

describe("unregistering objects", () => {
	test("removes an unregistered object from the search", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [
				{ id: "dune", title: "Dune" },
				{ id: "dracula", title: "Dracula" },
			]),
		);

		await succeeded(
			harness.call({
				actor: ALICE,
				workspace,
				operation: "acme/library.removeBooks",
				input: { ids: ["dune", "never-shelved"] },
			}),
		);

		expect(
			await search(harness, { actor: ALICE, workspace, query: "D" }),
		).toEqual(found({ id: "dracula", title: "Dracula" }));
	});

	test("leaves the object of another plugin with the same type and id registered", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [{ id: "dune", title: "Dune" }]),
		);
		await succeeded(
			shelve(
				harness,
				workspace,
				[{ id: "dune", title: "Dune, annotated" }],
				"acme/archive",
			),
		);

		await succeeded(
			harness.call({
				actor: ALICE,
				workspace,
				operation: "acme/archive.removeBooks",
				input: { ids: ["dune"] },
			}),
		);

		expect(
			await search(harness, { actor: ALICE, workspace, query: "Dune" }),
		).toEqual(found({ id: "dune", title: "Dune" }));
	});

	test("leaves an object of the plugin registered in another workspace", async () => {
		const harness = await startInstance();
		const alpha = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const beta = await harness.createWorkspace("Beta", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(shelve(harness, alpha, [{ id: "dune", title: "Dune" }]));

		await succeeded(
			harness.call({
				actor: ALICE,
				workspace: beta,
				operation: "acme/library.removeBooks",
				input: { ids: ["dune"] },
			}),
		);

		expect(
			await search(harness, { actor: ALICE, workspace: alpha, query: "Dune" }),
		).toEqual(found({ id: "dune", title: "Dune" }));
	});
});

describe("registering objects", () => {
	test("keeps the objects of two plugins with the same type and id apart", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [{ id: "dune", title: "Dune" }]),
		);

		await succeeded(
			shelve(
				harness,
				workspace,
				[{ id: "dune", title: "Dune, annotated" }],
				"acme/archive",
			),
		);

		expect(
			await search(harness, { actor: ALICE, workspace, query: "Dune" }),
		).toEqual(
			found(
				{ id: "dune", title: "Dune" },
				{ plugin: "acme/archive", id: "dune", title: "Dune, annotated" },
			),
		);
	});

	test("replaces the title of an object registered again", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [{ id: "dune", title: "Dune" }]),
		);

		await succeeded(
			shelve(harness, workspace, [{ id: "dune", title: "Messiah" }]),
		);

		expect(
			await search(harness, { actor: ALICE, workspace, query: "M" }),
		).toEqual(found({ id: "dune", title: "Messiah" }));
		expect(
			await search(harness, { actor: ALICE, workspace, query: "Dune" }),
		).toEqual(found());
	});

	test("registers a thousand objects at once", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		const books = Array.from({ length: 1000 }, (_, index) => ({
			id: `volume-${String(index).padStart(4, "0")}`,
			title: `Volume ${String(index).padStart(4, "0")}`,
		}));

		await succeeded(shelve(harness, workspace, books));

		expect(
			await search(harness, { actor: ALICE, workspace, query: "Volume 0999" }),
		).toEqual(found({ id: "volume-0999", title: "Volume 0999" }));
	});

	test.each([
		[
			"more than a thousand objects",
			Array.from({ length: 1001 }, (_, index) => ({
				id: `v${index}`,
				title: "Volume",
			})),
		],
		["an empty title", [{ id: "dune", title: " " }]],
		["an empty id", [{ id: "", title: "Dune" }]],
		[
			"the same object twice",
			[
				{ id: "dune", title: "Dune" },
				{ id: "dune", title: "Dune" },
			],
		],
	])(
		"fails the mutation and registers nothing for %s",
		async (_case, books) => {
			const harness = await startInstance();
			const workspace = await harness.createWorkspace("Library", [
				{ actor: ALICE, role: "owner" },
			]);

			const refused = await shelve(harness, workspace, books);

			expect(refused).toMatchObject({
				ok: false,
				failure: { code: "internal_error" },
			});
			expect(harness.logEntries).toContainEqual(
				expect.objectContaining({
					message: "operation failed",
					reason: "execute_threw",
					error: expect.objectContaining({
						name: "InvalidObjectRegistrationError",
					}),
				}),
			);
			expect(
				await search(harness, { actor: ALICE, workspace, query: "D" }),
			).toEqual(found());
		},
	);

	test("fails the mutation for an object the plugin registered in another workspace", async () => {
		const harness = await startInstance();
		const alpha = await harness.createWorkspace("Alpha", [
			{ actor: ALICE, role: "owner" },
		]);
		const beta = await harness.createWorkspace("Beta", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(shelve(harness, alpha, [{ id: "dune", title: "Dune" }]));

		const refused = await shelve(harness, beta, [
			{ id: "dune", title: "Dune Messiah" },
		]);

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "internal_error" },
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "operation failed",
				reason: "execute_threw",
				error: expect.objectContaining({
					name: "ObjectRegisteredInAnotherWorkspaceError",
				}),
			}),
		);
		expect(
			await search(harness, { actor: ALICE, workspace: alpha, query: "Dune" }),
		).toEqual(found({ id: "dune", title: "Dune" }));
		expect(
			await search(harness, { actor: ALICE, workspace: beta, query: "Dune" }),
		).toEqual(found());
	});

	test("leaves no object registered when the mutation fails afterwards", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);

		const failed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/library.shelveBooksOnAFullShelf",
			input: { books: [{ id: "dune", title: "Dune" }] },
		});

		expect(failed).toMatchObject({
			ok: false,
			failure: { code: "acme/library.shelf_full" },
		});
		expect(
			await search(harness, { actor: ALICE, workspace, query: "Dune" }),
		).toEqual(found());
	});

	test("fails a query that registers an object", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);

		const failed = await harness.call({
			actor: ALICE,
			workspace,
			operation: "acme/library.browseBooks",
			input: { books: [{ id: "dune", title: "Dune" }] },
		});

		expect(failed).toMatchObject({
			ok: false,
			failure: { code: "internal_error" },
		});
		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				reason: "execute_threw",
				error: expect.objectContaining({
					name: "ObjectRegisterChangedByQueryError",
				}),
			}),
		);
	});
});

describe("pages of the search", () => {
	test("orders by title and continues after the cursor, with the id breaking ties", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [
				{ id: "c", title: "Notes" },
				{ id: "a", title: "Notes" },
				{ id: "z", title: "Nausea" },
				{ id: "b", title: "Notes" },
			]),
		);

		const first = await search(harness, {
			actor: ALICE,
			workspace,
			query: "n",
			limit: 2,
		});
		const second = await search(harness, {
			actor: ALICE,
			workspace,
			query: "n",
			limit: 2,
			cursor: nextCursorOf(first),
		});

		expect(first).toEqual({
			ok: true,
			output: {
				objects: [
					{ plugin: "acme/library", type: "book", id: "z", title: "Nausea" },
					{ plugin: "acme/library", type: "book", id: "a", title: "Notes" },
				],
				nextCursor: expect.any(String),
			},
		});
		expect(second).toEqual(
			found({ id: "b", title: "Notes" }, { id: "c", title: "Notes" }),
		);
	});

	test("continues after the cursor of an object whose title and id have the longest encoding", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		const control = "\u0001";
		const title = control.repeat(200);
		await succeeded(
			shelve(harness, workspace, [
				{ id: `${control.repeat(199)}a`, title },
				{ id: `${control.repeat(199)}b`, title },
			]),
		);
		const first = await search(harness, {
			actor: ALICE,
			workspace,
			query: control,
			limit: 1,
		});

		const second = await search(harness, {
			actor: ALICE,
			workspace,
			query: control,
			limit: 1,
			cursor: nextCursorOf(first),
		});

		expect(second).toEqual(found({ id: `${control.repeat(199)}b`, title }));
	});

	test("rejects a cursor that names no position", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);

		const rejected = await search(harness, {
			actor: ALICE,
			workspace,
			query: "Dune",
			cursor: "not-a-cursor",
		});

		expect(rejected).toMatchObject({
			ok: false,
			failure: { code: "core.invalid_cursor" },
		});
	});

	test("takes percent signs and underscores in the query literally", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(
			shelve(harness, workspace, [
				{ id: "percent", title: "100% Dune" },
				{ id: "plain", title: "1000 Dunes" },
				{ id: "underscore", title: "a_b" },
				{ id: "letter", title: "axb" },
			]),
		);

		const percent = await search(harness, {
			actor: ALICE,
			workspace,
			query: "100%",
		});
		const underscore = await search(harness, {
			actor: ALICE,
			workspace,
			query: "a_",
		});

		expect(percent).toEqual(found({ id: "percent", title: "100% Dune" }));
		expect(underscore).toEqual(found({ id: "underscore", title: "a_b" }));
	});
});
