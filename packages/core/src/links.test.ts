import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	DATABASE_CAPABILITY,
	defineLinkType,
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

const CHECKED_OPERATIONS = [
	"core.linkObjects",
	"core.listLinks",
	"core.listBacklinks",
];

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const BOB: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-000000000b0b"),
};

const CITES = "acme/library.cites";

const REVIEWS = "acme/library.reviews";

const UNKNOWN_WORKSPACE = "00000000-0000-4000-8000-0000000000ff";

type ObjectRef = {
	readonly plugin: string;
	readonly type: string;
	readonly id: string;
};

function bookPlugin(name: string, linkTypes: readonly string[]): PluginPackage {
	const bookWrite = defineRight({
		name: `${name}.book.write`,
		defaultRoles: ["owner", "editor"],
	});
	return {
		packageName: `@workbench/plugin-${name}`,
		pluginId: name,
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name },
				rights: [bookWrite],
				linkTypes: linkTypes.map((linkType) =>
					defineLinkType({ name: linkType }),
				),
				operations: [
					defineOperation({
						name: "shelveBook",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ id: z.string(), title: z.string() }),
						output: z.object({}),
						execute: async ({ id, title }, ctx) => {
							await ctx.objects.register([{ type: "book", id, title }]);
							return {};
						},
					}),
					defineOperation({
						name: "removeBookFromAFullShelf",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ id: z.string() }),
						output: z.object({}),
						execute: async ({ id }, ctx) => {
							await ctx.objects.unregister([{ type: "book", id }]);
							throw new OperationError(
								"rejected",
								"shelf_full",
								"the shelf is full",
							);
						},
					}),
					defineOperation({
						name: "removeBook",
						kind: "mutation",
						target: "workspace",
						right: bookWrite.name,
						input: z.object({ id: z.string() }),
						output: z.object({}),
						execute: async ({ id }, ctx) => {
							await ctx.objects.unregister([{ type: "book", id }]);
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

function startInstance(): Promise<OperationHarness> {
	return startInstanceAlongside([]);
}

async function startInstanceAlongside(
	plugins: readonly PluginPackage[],
): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [
			bookPlugin("acme/library", [CITES, REVIEWS]),
			bookPlugin("acme/archive", []),
			...plugins,
		],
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

async function shelve(
	harness: OperationHarness,
	workspace: string,
	{ plugin, id, title }: { plugin: string; id: string; title: string },
): Promise<ObjectRef> {
	await succeeded(
		harness.call({
			actor: ALICE,
			workspace,
			operation: `${plugin}.shelveBook`,
			input: { id, title },
		}),
	);
	return { plugin, type: "book", id };
}

function link(
	harness: OperationHarness,
	workspace: string,
	{
		from,
		to,
		type = CITES,
		actor = ALICE,
	}: {
		readonly from: ObjectRef;
		readonly to: ObjectRef;
		readonly type?: string;
		readonly actor?: Actor;
	},
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace,
		operation: "core.linkObjects",
		input: { from, to, type },
	});
}

function listLinks(
	harness: OperationHarness,
	workspace: string,
	object: ObjectRef,
	{ actor = ALICE, limit = 10, cursor = null }: ListOptions = {},
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace,
		operation: "core.listLinks",
		input: { object, limit, cursor },
	});
}

type ListOptions = {
	readonly actor?: Actor;
	readonly limit?: number;
	readonly cursor?: string | null;
};

function listBacklinks(
	harness: OperationHarness,
	workspace: string,
	object: ObjectRef,
	{
		actor = ALICE,
		type = null,
		limit = 10,
		cursor = null,
	}: ListOptions & { readonly type?: string | null } = {},
): Promise<OperationResult> {
	return harness.call({
		actor,
		workspace,
		operation: "core.listBacklinks",
		input: { object, type, limit, cursor },
	});
}

async function auditEntries(
	harness: OperationHarness,
	workspace: string,
): Promise<readonly unknown[]> {
	const listed = await harness.call({
		actor: ALICE,
		workspace,
		operation: "core.listAuditEntries",
		input: { limit: 100, cursor: null },
	});
	return z
		.object({
			ok: z.literal(true),
			output: z.object({ entries: z.array(z.unknown()) }),
		})
		.parse(listed).output.entries;
}

const DENIED_FOREIGN_OBJECT = expect.objectContaining({
	actor: ALICE,
	operation: "core.linkObjects",
	result: "denied",
	reason: "object_not_found",
});

function linked(
	...links: readonly {
		readonly type?: string;
		readonly object: ObjectRef;
		readonly title: string;
	}[]
): OperationResult {
	return {
		ok: true,
		output: {
			links: links.map(({ type = CITES, object, title }) => ({
				type,
				object: { ...object, title },
			})),
			nextCursor: null,
		},
	};
}

describe("linking objects", () => {
	test("links an object of one plugin to an object of another through a declared link type", async () => {
		const harness = await startInstance();
		const workspace = await harness.createWorkspace("Library", [
			{ actor: ALICE, role: "owner" },
		]);
		const essay = await shelve(harness, workspace, {
			plugin: "acme/library",
			id: "essay",
			title: "Essay",
		});
		const dune = await shelve(harness, workspace, {
			plugin: "acme/archive",
			id: "dune",
			title: "Dune",
		});

		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		expect(await listLinks(harness, workspace, essay)).toEqual(
			linked({ object: dune, title: "Dune" }),
		);
		expect(await listBacklinks(harness, workspace, dune)).toEqual(
			linked({ object: essay, title: "Essay" }),
		);
	});
});

function nextCursorOf(result: OperationResult): string {
	if (!result.ok) throw new Error(`the listing failed: ${result.failure.code}`);
	return z.object({ nextCursor: z.string() }).parse(result.output).nextCursor;
}

const NOT_FOUND = (code: string): OperationResult => ({
	ok: false,
	failure: {
		code,
		kind: "not_found",
		detail: expect.any(String),
		issues: [],
	},
});

async function libraryWith(
	harness: OperationHarness,
	members: Parameters<OperationHarness["createWorkspace"]>[1],
): Promise<{ workspace: string; essay: ObjectRef; dune: ObjectRef }> {
	const workspace = await harness.createWorkspace("Library", members);
	const essay = await shelve(harness, workspace, {
		plugin: "acme/library",
		id: "essay",
		title: "Essay",
	});
	const dune = await shelve(harness, workspace, {
		plugin: "acme/archive",
		id: "dune",
		title: "Dune",
	});
	return { workspace, essay, dune };
}

describe("links that are refused", () => {
	test("refuses a link to an object of another workspace as if the object did not exist", async () => {
		const harness = await startInstance();
		const { workspace, essay } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		const foreign = await harness.createWorkspace("Foreign", [
			{ actor: ALICE, role: "owner" },
		]);
		const foreignBook = await shelve(harness, foreign, {
			plugin: "acme/archive",
			id: "emma",
			title: "Emma",
		});

		const refused = await link(harness, workspace, {
			from: essay,
			to: foreignBook,
		});

		expect(refused).toEqual(NOT_FOUND("object_not_found"));
		expect(await listLinks(harness, workspace, essay)).toEqual(linked());
		expect(await listBacklinks(harness, foreign, foreignBook)).toEqual(
			linked(),
		);
		expect(await auditEntries(harness, workspace)).toContainEqual(
			DENIED_FOREIGN_OBJECT,
		);
	});

	test("refuses a link from an object of another workspace", async () => {
		const harness = await startInstance();
		const { workspace, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		const foreign = await harness.createWorkspace("Foreign", [
			{ actor: ALICE, role: "owner" },
		]);
		const foreignBook = await shelve(harness, foreign, {
			plugin: "acme/library",
			id: "emma",
			title: "Emma",
		});

		const refused = await link(harness, workspace, {
			from: foreignBook,
			to: dune,
		});

		expect(refused).toEqual(NOT_FOUND("object_not_found"));
		expect(await listBacklinks(harness, workspace, dune)).toEqual(linked());
		expect(await auditEntries(harness, workspace)).toContainEqual(
			DENIED_FOREIGN_OBJECT,
		);
	});

	test("refuses a link with a link type no active plugin declares", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await link(harness, workspace, {
			from: essay,
			to: dune,
			type: "acme/archive.cites",
		});

		expect(refused).toEqual({
			ok: false,
			failure: {
				code: "core.undeclared_link_type",
				kind: "rejected",
				detail: 'no active plugin declares the link type "acme/archive.cites"',
				issues: [],
			},
		});
		expect(await listLinks(harness, workspace, essay)).toEqual(linked());
	});

	test("refuses a link from an object to itself", async () => {
		const harness = await startInstance();
		const { workspace, essay } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await link(harness, workspace, { from: essay, to: essay });

		expect(refused).toEqual({
			ok: false,
			failure: {
				code: "core.self_link",
				kind: "rejected",
				detail: "an object cannot link to itself",
				issues: [],
			},
		});
		expect(await listLinks(harness, workspace, essay)).toEqual(linked());
	});

	test("refuses a link from an object nobody registered", async () => {
		const harness = await startInstance();
		const { workspace, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await link(harness, workspace, {
			from: { plugin: "acme/library", type: "book", id: "never-shelved" },
			to: dune,
		});

		expect(refused).toEqual(NOT_FOUND("object_not_found"));
	});

	test("refuses a viewer who links two objects", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);

		const refused = await link(harness, workspace, {
			from: essay,
			to: dune,
			actor: BOB,
		});

		expect(refused).toMatchObject({
			ok: false,
			failure: { code: "missing_right", kind: "forbidden" },
		});
		expect(await listLinks(harness, workspace, essay)).toEqual(linked());
	});
});

const vanishingReviewTarget: PluginPackage = {
	packageName: "@workbench/plugin-vanishing",
	pluginId: "acme/vanishing",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/vanishing", capabilities: [DATABASE_CAPABILITY] },
		}),
	loadMigrations: async () => [
		{
			name: "0001_unregister_review_targets.sql",
			sql: `CREATE FUNCTION unregister_review_target() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM core.objects WHERE (plugin, type, id) = (NEW.to_plugin, NEW.to_type, NEW.to_id); RETURN NEW; END $$;
CREATE TRIGGER unregister_review_target BEFORE INSERT ON core.links FOR EACH ROW WHEN (NEW.link_type = '${REVIEWS}') EXECUTE FUNCTION unregister_review_target();`,
		},
	],
};

describe("linking an object unregistered meanwhile", () => {
	test("refuses the link as if the object did not exist", async () => {
		const harness = await startInstanceAlongside([vanishingReviewTarget]);
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);

		const refused = await link(harness, workspace, {
			from: essay,
			to: dune,
			type: REVIEWS,
		});

		expect(refused).toEqual(NOT_FOUND("object_not_found"));
	});
});

describe("linking the same objects again", () => {
	test("keeps a single link", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		const again = await link(harness, workspace, { from: essay, to: dune });

		expect(again).toEqual({
			ok: true,
			output: { from: essay, to: dune, type: CITES },
		});
		expect(await listLinks(harness, workspace, essay)).toEqual(
			linked({ object: dune, title: "Dune" }),
		);
	});
});

function removeBook(
	harness: OperationHarness,
	workspace: string,
	{ plugin, id }: ObjectRef,
	operation = "removeBook",
): Promise<OperationResult> {
	return harness.call({
		actor: ALICE,
		workspace,
		operation: `${plugin}.${operation}`,
		input: { id },
	});
}

describe("unregistering a linked object", () => {
	test("removes the links that point to it", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		const emma = await shelve(harness, workspace, {
			plugin: "acme/archive",
			id: "emma",
			title: "Emma",
		});
		await succeeded(link(harness, workspace, { from: essay, to: dune }));
		await succeeded(link(harness, workspace, { from: essay, to: emma }));

		await succeeded(removeBook(harness, workspace, dune));

		expect(await listLinks(harness, workspace, essay)).toEqual(
			linked({ object: emma, title: "Emma" }),
		);
	});

	test("removes the links that start at it", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		await succeeded(removeBook(harness, workspace, essay));
		await shelve(harness, workspace, {
			plugin: "acme/library",
			id: "essay",
			title: "Essay",
		});

		expect(await listBacklinks(harness, workspace, dune)).toEqual(linked());
		expect(await listLinks(harness, workspace, essay)).toEqual(linked());
	});

	test("keeps the links when the mutation that unregisters it fails afterwards", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		const failed = await removeBook(
			harness,
			workspace,
			dune,
			"removeBookFromAFullShelf",
		);

		expect(failed).toEqual({
			ok: false,
			failure: {
				code: "acme/archive.shelf_full",
				kind: "rejected",
				detail: "the shelf is full",
				issues: [],
			},
		});
		expect(await listLinks(harness, workspace, essay)).toEqual(
			linked({ object: dune, title: "Dune" }),
		);
	});

	test("answers the links of an object no longer registered as for an object that does not exist", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));
		await succeeded(removeBook(harness, workspace, dune));

		const links = await listLinks(harness, workspace, dune);
		const backlinks = await listBacklinks(harness, workspace, dune);

		expect(links).toEqual(NOT_FOUND("object_not_found"));
		expect(backlinks).toEqual(NOT_FOUND("object_not_found"));
	});
});

describe("backlinks of an object", () => {
	test("lists the backlinks of one link type only when asked for it", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		const review = await shelve(harness, workspace, {
			plugin: "acme/library",
			id: "review",
			title: "Review",
		});
		await succeeded(link(harness, workspace, { from: essay, to: dune }));
		await succeeded(
			link(harness, workspace, { from: review, to: dune, type: REVIEWS }),
		);

		const reviews = await listBacklinks(harness, workspace, dune, {
			type: REVIEWS,
		});
		const all = await listBacklinks(harness, workspace, dune);

		expect(reviews).toEqual(
			linked({ type: REVIEWS, object: review, title: "Review" }),
		);
		expect(all).toEqual(
			linked(
				{ object: essay, title: "Essay" },
				{ type: REVIEWS, object: review, title: "Review" },
			),
		);
	});

	test("shows the backlinks to a viewer of the workspace", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
			{ actor: BOB, role: "viewer" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		const backlinks = await listBacklinks(harness, workspace, dune, {
			actor: BOB,
		});

		expect(backlinks).toEqual(linked({ object: essay, title: "Essay" }));
	});

	test("answers a non-member exactly as for a workspace that does not exist", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		const refused = await listBacklinks(harness, workspace, dune, {
			actor: BOB,
		});
		const unknown = await listBacklinks(harness, UNKNOWN_WORKSPACE, dune, {
			actor: BOB,
		});

		expect(refused).toEqual(NOT_FOUND("workspace_not_found"));
		expect(unknown).toEqual(refused);
	});

	test("refuses the backlinks of an object of another workspace to a member of only their own", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));
		const own = await harness.createWorkspace("Own", [
			{ actor: BOB, role: "owner" },
		]);

		const refused = await listBacklinks(harness, own, dune, { actor: BOB });

		expect(refused).toEqual(NOT_FOUND("object_not_found"));
	});
});

describe("pages of links", () => {
	test("orders the links by link type and object and continues after the cursor", async () => {
		const harness = await startInstance();
		const { workspace, essay, dune } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);
		const emma = await shelve(harness, workspace, {
			plugin: "acme/archive",
			id: "emma",
			title: "Emma",
		});
		await succeeded(link(harness, workspace, { from: essay, to: emma }));
		await succeeded(
			link(harness, workspace, { from: essay, to: dune, type: REVIEWS }),
		);
		await succeeded(link(harness, workspace, { from: essay, to: dune }));

		const first = await listLinks(harness, workspace, essay, { limit: 2 });
		const second = await listLinks(harness, workspace, essay, {
			limit: 2,
			cursor: nextCursorOf(first),
		});

		expect(first).toEqual({
			ok: true,
			output: {
				links: [
					{ type: CITES, object: { ...dune, title: "Dune" } },
					{ type: CITES, object: { ...emma, title: "Emma" } },
				],
				nextCursor: expect.any(String),
			},
		});
		expect(second).toEqual(
			linked({ type: REVIEWS, object: dune, title: "Dune" }),
		);
	});

	test("rejects a cursor that names no position", async () => {
		const harness = await startInstance();
		const { workspace, essay } = await libraryWith(harness, [
			{ actor: ALICE, role: "owner" },
		]);

		const rejected = await listLinks(harness, workspace, essay, {
			cursor: "bm90IGEgY3Vyc29y",
		});

		expect(rejected).toMatchObject({
			ok: false,
			failure: { code: "core.invalid_cursor", kind: "rejected" },
		});
	});
});
