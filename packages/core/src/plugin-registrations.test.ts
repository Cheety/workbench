import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	contribute,
	defineEvent,
	defineEventSubscription,
	defineExtensionPoint,
	defineOperation,
	definePlugin,
	defineRight,
	eventSubscriptionCapability,
} from "@workbench/sdk";
import { z } from "zod";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const CHECKED_OPERATIONS = ["core.listPluginRegistrations"];

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const templates = defineExtensionPoint({
	plugin: "acme/documents",
	name: "templates",
	schema: z.object({
		key: z.string().regex(/^[a-z-]+$/),
		token: z.string().optional(),
	}),
});

const documentCreated = defineEvent({
	plugin: "acme/documents",
	name: "DocumentCreated",
	version: 2,
	payload: z.object({ documentId: z.string() }),
});

const documentRead = defineRight({
	name: "acme/documents.document.read",
	defaultRoles: ["owner"],
});

const listDocuments = defineOperation({
	name: "listDocuments",
	kind: "query",
	target: "workspace",
	right: documentRead.name,
	input: z.object({}),
	output: z.object({ documents: z.array(z.string()) }),
	execute: async () => ({ documents: [] }),
});

const DOCUMENTS = {
	packageName: "@fixture/plugin-documents",
	pluginId: "acme/documents",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/documents" },
			rights: [documentRead],
			operations: [listDocuments],
			events: [documentCreated],
			extensionPoints: [templates],
		}),
} satisfies PluginPackage;

function contributor(
	name: "acme/gallery" | "acme/archive" | "acme/minutes",
	value: unknown,
): PluginPackage {
	return {
		packageName: `@fixture/plugin-${name.slice("acme/".length)}`,
		pluginId: name,
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: { name },
				contributions: [contribute(templates, value)],
			}),
	};
}

const SEARCH = {
	packageName: "@fixture/plugin-search",
	pluginId: "acme/search",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: {
				name: "acme/search",
				capabilities: [eventSubscriptionCapability(documentCreated)],
			},
			subscriptions: [
				defineEventSubscription({
					event: documentCreated,
					handle: async () => {},
				}),
			],
		}),
} satisfies PluginPackage;

const harnesses: OperationHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function registrationsSeenBy(
	actor: Actor,
	plugins: readonly PluginPackage[],
): Promise<unknown> {
	const rawHarness = await startOperationHarness({ plugins });
	harnesses.push(rawHarness);
	const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
	await harness.createUser({ id: actor.id, name: "alice" });
	const listed = await harness.call({
		actor,
		workspace: null,
		operation: "core.listPluginRegistrations",
		input: {},
	});
	if (!listed.ok)
		throw new Error(
			`listing the registrations failed with ${listed.failure.code}`,
		);
	return listed.output;
}

describe("the registrations of the active plugins", () => {
	test("lists the operations, extension points, events and subscriptions of each active plugin to every user, by plugin", async () => {
		const listed = await registrationsSeenBy(ALICE, [DOCUMENTS, SEARCH]);

		expect(listed).toEqual({
			plugins: [
				{
					plugin: "acme/documents",
					operations: [{ name: "acme/documents.listDocuments", kind: "query" }],
					extensionPoints: [
						{ name: "acme/documents.templates", contributions: [] },
					],
					events: [{ name: "acme/documents.DocumentCreated", version: 2 }],
					subscriptions: [],
				},
				{
					plugin: "acme/search",
					operations: [],
					extensionPoints: [],
					events: [],
					subscriptions: [{ event: "acme/documents.DocumentCreated" }],
				},
			],
		});
	});

	test("names for an extension point each plugin whose contribution it accepted, in the order of the plugin IDs", async () => {
		const listed = await registrationsSeenBy(ALICE, [
			DOCUMENTS,
			contributor("acme/minutes", { key: "minutes" }),
			contributor("acme/archive", { key: "Not A Key" }),
			contributor("acme/gallery", { key: "tiles" }),
		]);

		expect(listed).toMatchObject({
			plugins: expect.arrayContaining([
				expect.objectContaining({
					plugin: "acme/documents",
					extensionPoints: [
						{
							name: "acme/documents.templates",
							contributions: [
								{ plugin: "acme/gallery" },
								{ plugin: "acme/minutes" },
							],
						},
					],
				}),
			]),
		});
	});

	test("shows no value of a contribution, since only the declaring plugin may read it", async () => {
		const listed = await registrationsSeenBy(ALICE, [
			DOCUMENTS,
			contributor("acme/gallery", {
				key: "tiles",
				token: "never-shown-token",
			}),
		]);

		expect(JSON.stringify(listed)).not.toContain("never-shown-token");
	});
});
