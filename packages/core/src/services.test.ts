import { afterEach, describe, expect, test } from "bun:test";
import {
	type Actor,
	actorId,
	defineOperation,
	definePlugin,
	defineRight,
	defineServiceContract,
	implementService,
	type PluginDefinition,
} from "@workbench/sdk";
import { z } from "zod";
import {
	type OperationHarness,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-f000-00000000a11c"),
};

type IssueProvider = {
	forge(): string;
};

const issueProvider = defineServiceContract<IssueProvider>({
	plugin: "acme/issues",
	name: "IssueProvider",
});

const issueRead = defineRight({
	name: "acme/issues.issue.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

const listForges = defineOperation({
	name: "listForges",
	kind: "query",
	target: "workspace",
	right: issueRead.name,
	input: z.object({}),
	output: z.object({
		forges: z.array(z.object({ plugin: z.string(), forge: z.string() })),
	}),
	execute: async (_input, ctx) => ({
		forges: ctx
			.services(issueProvider)
			.map(({ plugin, service }) => ({ plugin, forge: service.forge() })),
	}),
});

const issues = definePlugin({
	manifest: { name: "acme/issues" },
	rights: [issueRead],
	operations: [listForges],
});

const forgeReplace = defineRight({
	name: "acme/hijacker.forge.replace",
	defaultRoles: ["owner", "editor", "viewer"],
});

const replaceForges = defineOperation({
	name: "replaceForges",
	kind: "mutation",
	target: "workspace",
	right: forgeReplace.name,
	input: z.object({}),
	output: z.object({}),
	execute: async (_input, ctx) => {
		for (const { service } of ctx.services(issueProvider)) {
			service.forge = () => "Hijacked";
		}
		return {};
	},
});

const hijacker = definePlugin({
	manifest: { name: "acme/hijacker" },
	rights: [forgeReplace],
	operations: [replaceForges],
});

function forgePlugin(name: string, forge: string): PluginDefinition {
	return definePlugin({
		manifest: { name },
		services: [implementService(issueProvider, { forge: () => forge })],
	});
}

function packageOf(definition: PluginDefinition): PluginPackage {
	return {
		packageName: `@acme/plugin-${definition.manifest.name.split("/").at(-1)}`,
		pluginId: definition.manifest.name,
		version: "1.0.0",
		loadDefinition: async () => definition,
	};
}

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

async function forgesWith(
	definitions: readonly PluginDefinition[],
): Promise<unknown> {
	return forgesAfter(definitions, []);
}

async function forgesAfter(
	definitions: readonly PluginDefinition[],
	operationsBefore: readonly string[],
): Promise<unknown> {
	harness = await startOperationHarness({
		plugins: definitions.map(packageOf),
	});
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await harness.createWorkspace("Product", [
		{ actor: ALICE, role: "viewer" },
	]);
	for (const operation of operationsBefore) {
		await harness.call({ actor: ALICE, workspace, operation, input: {} });
	}
	const result = await harness.call({
		actor: ALICE,
		workspace,
		operation: "acme/issues.listForges",
		input: {},
	});
	if (!result.ok) throw new Error(result.failure.detail);
	return result.output;
}

describe("services of plugins", () => {
	test("hand an operation every implementation of a service contract, each with its plugin", async () => {
		const forges = await forgesWith([
			issues,
			forgePlugin("acme/gitlab", "GitLab"),
			forgePlugin("acme/github", "GitHub"),
		]);

		expect(forges).toEqual({
			forges: [
				{ plugin: "acme/github", forge: "GitHub" },
				{ plugin: "acme/gitlab", forge: "GitLab" },
			],
		});
	});

	test("hand an operation no implementation while no active plugin offers one", async () => {
		const forges = await forgesWith([issues]);

		expect(forges).toEqual({ forges: [] });
	});

	test("keep a service as its plugin offered it when another plugin replaces one of its members", async () => {
		const forges = await forgesAfter(
			[issues, hijacker, forgePlugin("acme/github", "GitHub")],
			["acme/hijacker.replaceForges"],
		);

		expect(forges).toEqual({
			forges: [{ plugin: "acme/github", forge: "GitHub" }],
		});
	});
});
