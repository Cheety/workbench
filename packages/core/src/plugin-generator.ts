import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import corePackage from "../package.json";
import { systemFailureReason } from "./failure-reason.ts";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import {
	InvalidPluginIdError,
	isReservedPublisher,
	type PluginId,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import { quote } from "./quote.ts";

const DIRECTORY_PREFIX = "plugin-";

const DIRECTORY_SEPARATOR = "--";

const EXISTING_PATH = "EEXIST";

const FORMATTER_LINE_WIDTH = 80;

export type PluginPackageRequest = {
	readonly packagesDirectory: string;
	readonly pluginId: string;
};

export type PluginPackageRefusal =
	| "invalid_plugin_id"
	| "reserved_publisher"
	| "plugin_id_taken"
	| "package_exists";

export type PluginPackageCreation =
	| {
			readonly kind: "created";
			readonly directory: string;
			readonly packageName: string;
	  }
	| {
			readonly kind: "refused";
			readonly reason: PluginPackageRefusal;
			readonly problem: string;
	  };

type RequestedPluginId =
	| { readonly valid: true; readonly id: PluginId }
	| { readonly valid: false; readonly problem: string };

function requestedPluginId(requested: string): RequestedPluginId {
	try {
		return { valid: true, id: pluginId(requested) };
	} catch (error) {
		if (!(error instanceof InvalidPluginIdError)) throw error;
		return { valid: false, problem: error.message };
	}
}

export async function createPluginPackage({
	packagesDirectory,
	pluginId: requested,
}: PluginPackageRequest): Promise<PluginPackageCreation> {
	const read = requestedPluginId(requested);
	if (!read.valid)
		return {
			kind: "refused",
			reason: "invalid_plugin_id",
			problem: read.problem,
		};
	const { id } = read;
	const { publisher, name } = pluginIdParts(id);
	if (isReservedPublisher(publisher))
		return {
			kind: "refused",
			reason: "reserved_publisher",
			problem: `the publisher ${quote(publisher)} of the plugin ${quote(id)} is reserved for the built-in plugins`,
		};
	const { packages } = await discoverPluginPackages(packagesDirectory)();
	const taken = packages.find((found) => found.pluginId === id);
	if (taken !== undefined)
		return {
			kind: "refused",
			reason: "plugin_id_taken",
			problem: `the package ${quote(taken.packageName)} already declares the plugin ${quote(id)}`,
		};
	const packageName = `@${publisher}/${DIRECTORY_PREFIX}${name}`;
	const directory = join(
		packagesDirectory,
		`${DIRECTORY_PREFIX}${publisher}${DIRECTORY_SEPARATOR}${name}`,
	);
	if ((await createDirectoryOnce(directory)) === "exists")
		return {
			kind: "refused",
			reason: "package_exists",
			problem: `${directory} already exists`,
		};
	try {
		for (const [path, content] of Object.entries(
			filesOf({ pluginId: id, name, packageName }),
		))
			await Bun.write(join(directory, path), content);
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	return { kind: "created", directory, packageName };
}

async function createDirectoryOnce(
	directory: string,
): Promise<"created" | "exists"> {
	try {
		await mkdir(directory);
		return "created";
	} catch (error) {
		if (systemFailureReason(error) === EXISTING_PATH) return "exists";
		throw error;
	}
}

type GeneratedNames = {
	readonly pluginId: string;
	readonly name: string;
	readonly packageName: string;
};

function filesOf({
	pluginId,
	name,
	packageName,
}: GeneratedNames): Record<string, string> {
	const title = titleOf(name);
	return {
		"package.json": packageJsonOf(pluginId, packageName),
		"migrations/.gitkeep": "",
		"src/plugin.ts": SERVER_PART,
		"src/plugin.test.ts": serverPartTestOf(pluginId),
		"src/contract/index.ts": contractOf(pluginId),
		"src/client/catalog.ts": CLIENT_CATALOG,
		"src/client/index.tsx": CLIENT_PART,
		"src/client/messages/en.json": messagesOf(title),
		"src/client/messages/de.json": messagesOf(title),
	};
}

function titleOf(name: string): string {
	const words = name.split("-").join(" ");
	return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function packageJsonOf(pluginId: string, packageName: string): string {
	const packageJson = {
		name: packageName,
		version: "0.1.0",
		private: true,
		type: "module",
		exports: { "./contract": "./src/contract/index.ts" },
		workbench: {
			plugin: {
				name: pluginId,
				entry: "./src/plugin.ts",
				migrations: "./migrations",
				client: "./src/client/index.tsx",
				catalog: "./src/client/catalog.ts",
			},
		},
		dependencies: {
			"@workbench/sdk": "workspace:*",
			"@workbench/ui": "workspace:*",
			react: corePackage.dependencies.react,
		},
		devDependencies: { "@workbench/core": "workspace:*" },
	};
	return `${JSON.stringify(packageJson, null, "\t")}\n`;
}

function contractOf(pluginId: string): string {
	const declaration = "export const PLUGIN_ID =";
	const value = `${JSON.stringify(pluginId)};`;
	const line = `${declaration} ${value}`;
	return line.length <= FORMATTER_LINE_WIDTH
		? `${line}\n`
		: `${declaration}\n\t${value}\n`;
}

const SERVER_PART = `import { DATABASE_CAPABILITY, definePlugin } from "@workbench/sdk";
import { PLUGIN_ID } from "./contract/index.ts";

export default definePlugin({
	manifest: { name: PLUGIN_ID, capabilities: [DATABASE_CAPABILITY] },
});
`;

function serverPartTestOf(pluginId: string): string {
	return `import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	type OperationHarness,
	pluginPackageAt,
	startOperationHarness,
} from "@workbench/core/testing";
import { PLUGIN_ID } from "./contract/index.ts";

let harness: OperationHarness | undefined;

afterEach(async () => {
	await harness?.stop();
	harness = undefined;
});

describe(${JSON.stringify(`the plugin ${pluginId}`)}, () => {
	test("starts in an instance", async () => {
		harness = await startOperationHarness({
			plugins: [await pluginPackageAt(join(import.meta.dir, ".."))],
		});

		expect(harness.logEntries).toContainEqual(
			expect.objectContaining({
				message: "plugin activated",
				plugin: PLUGIN_ID,
			}),
		);
	});
});
`;
}

const CLIENT_CATALOG = `import { type Translations, defineClientCatalog } from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export default defineClientCatalog({
	messages: { en, de } satisfies Translations<typeof en>,
	views: [{ id: "overview", title: "viewTitle", regions: ["main"] }],
});
`;

const CLIENT_PART = `import { defineClientPlugin } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import catalog from "./catalog.ts";

function OverviewView() {
	const messages = useMessages(catalog.messages);
	return (
		<section className="grid gap-2">
			<h2 className="font-semibold text-2xl">{messages.viewTitle}</h2>
		</section>
	);
}

export default defineClientPlugin(catalog, {
	views: { overview: OverviewView },
});
`;

function messagesOf(title: string): string {
	return `${JSON.stringify({ viewTitle: title }, null, "\t")}\n`;
}
