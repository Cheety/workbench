import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import corePackage from "../package.json";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import { PLUGIN_ID_SEPARATOR, pluginIdProblem } from "./plugin-id.ts";
import { quote } from "./quote.ts";
import { systemFailureReason } from "./system-error.ts";

const DIRECTORY_PREFIX = "plugin-";

const EXISTING_PATH = "EEXIST";

const FORMATTER_LINE_WIDTH = 80;

export class InvalidPluginIdError extends Error {
	constructor(pluginId: string, problem: string) {
		super(`the plugin ID ${quote(pluginId)} ${problem}`);
		this.name = "InvalidPluginIdError";
	}
}

export class PluginPackageExistsError extends Error {
	constructor(directory: string) {
		super(`${directory} already exists`);
		this.name = "PluginPackageExistsError";
	}
}

export class PluginIdTakenError extends Error {
	constructor(pluginId: string, packageName: string) {
		super(
			`the package ${quote(packageName)} already declares the plugin ${quote(pluginId)}`,
		);
		this.name = "PluginIdTakenError";
	}
}

export type PluginPackageRequest = {
	readonly packagesDirectory: string;
	readonly pluginId: string;
};

export type CreatedPluginPackage = {
	readonly directory: string;
	readonly packageName: string;
};

export async function createPluginPackage({
	packagesDirectory,
	pluginId,
}: PluginPackageRequest): Promise<CreatedPluginPackage> {
	const problem = pluginIdProblem(pluginId);
	if (problem !== undefined) throw new InvalidPluginIdError(pluginId, problem);
	const [publisher = "", name = ""] = pluginId.split(PLUGIN_ID_SEPARATOR);
	const { packages } = await discoverPluginPackages(packagesDirectory)();
	const taken = packages.find((found) => found.pluginId === pluginId);
	if (taken !== undefined)
		throw new PluginIdTakenError(pluginId, taken.packageName);
	const directoryName = `${DIRECTORY_PREFIX}${name}`;
	const packageName = `@${publisher}/${directoryName}`;
	const directory = join(packagesDirectory, directoryName);
	await createDirectoryOnce(directory);
	try {
		for (const [path, content] of Object.entries(
			filesOf({ pluginId, name, packageName }),
		))
			await Bun.write(join(directory, path), content);
	} catch (error) {
		await rm(directory, { recursive: true, force: true });
		throw error;
	}
	return { directory, packageName };
}

async function createDirectoryOnce(directory: string): Promise<void> {
	try {
		await mkdir(directory);
	} catch (error) {
		if (systemFailureReason(error) === EXISTING_PATH)
			throw new PluginPackageExistsError(directory);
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
	const declaration = "export const PLUGIN_NAME =";
	const value = `${JSON.stringify(pluginId)};`;
	const line = `${declaration} ${value}`;
	return line.length <= FORMATTER_LINE_WIDTH
		? `${line}\n`
		: `${declaration}\n\t${value}\n`;
}

const SERVER_PART = `import { DATABASE_CAPABILITY, definePlugin } from "@workbench/sdk";
import { PLUGIN_NAME } from "./contract/index.ts";

export default definePlugin({
	manifest: { name: PLUGIN_NAME, capabilities: [DATABASE_CAPABILITY] },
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
import { PLUGIN_NAME } from "./contract/index.ts";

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
				plugin: PLUGIN_NAME,
			}),
		);
	});
});
`;
}

const CLIENT_PART = `import { type Catalog, defineClientPlugin } from "@workbench/sdk/client";
import { useMessages } from "@workbench/ui";
import de from "./messages/de.json";
import en from "./messages/en.json";

const MESSAGES = { en, de } satisfies Catalog<typeof en>;

function OverviewView() {
	const messages = useMessages(MESSAGES);
	return (
		<section className="grid gap-2">
			<h2 className="font-semibold text-2xl">{messages.viewTitle}</h2>
		</section>
	);
}

export default defineClientPlugin({
	messages: MESSAGES,
	views: [
		{
			id: "overview",
			title: "viewTitle",
			component: OverviewView,
			regions: ["main"],
		},
	],
});
`;

function messagesOf(title: string): string {
	return `${JSON.stringify({ viewTitle: title }, null, "\t")}\n`;
}
