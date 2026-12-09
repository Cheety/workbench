import {
	checkClientCatalog,
	type ValidClientCatalog,
} from "./client/client-catalog.ts";
import { describeThrown, summarize } from "./failure-reason.ts";
import { readMigrations } from "./migration-files.ts";
import {
	importDefault,
	type PluginDeclaration,
	readPluginDeclaration,
} from "./plugin-discovery.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";
import {
	BUILT_IN_CAPABILITIES,
	type ValidPlugin,
	validatePlugin,
} from "./plugin-manifest.ts";
import { quote } from "./quote.ts";
import type { Migration } from "./schema-migrations.ts";

export type CheckedPluginPackage = {
	readonly root: string;
	readonly packageName: string;
	readonly pluginId: string;
	readonly publisher: string;
	readonly version: string;
	readonly description: string | null;
	readonly essential: boolean;
	readonly workbench: string | null;
	readonly requires: Readonly<Record<string, string>>;
	readonly optional: Readonly<Record<string, string>>;
	readonly entry: string;
	readonly migrations: readonly Migration[];
	readonly client:
		| {
				readonly entry: string;
				readonly catalog: ValidClientCatalog;
		  }
		| undefined;
};

export type PluginPackageCheck =
	| { readonly kind: "plugin"; readonly pluginPackage: CheckedPluginPackage }
	| { readonly kind: "not_a_plugin" }
	| {
			readonly kind: "invalid";
			readonly publisher: string | null;
			readonly problems: readonly string[];
	  };

export async function checkPluginPackage(
	root: string,
): Promise<PluginPackageCheck> {
	const read = await readPluginDeclaration(root);
	switch (read.kind) {
		case "none":
			return { kind: "not_a_plugin" };
		case "unreadable":
			return {
				kind: "invalid",
				publisher:
					read.pluginId === null
						? null
						: pluginIdParts(pluginId(read.pluginId)).publisher,
				problems: [`${root}: ${read.problem}`],
			};
		case "declared":
			return checkDeclaredPlugin(read.declaration);
	}
}

async function checkDeclaredPlugin(
	declaration: PluginDeclaration,
): Promise<PluginPackageCheck> {
	const manifest = await checkManifest(declaration);
	const migrations = await checkMigrations(declaration);
	const client = await checkClient(declaration);
	const problems = [
		...manifest.problems,
		...migrations.problems,
		...client.problems,
	];
	const { publisher } = pluginIdParts(pluginId(declaration.pluginId));
	if (manifest.plugin === undefined || problems.length > 0)
		return { kind: "invalid", publisher, problems };
	return {
		kind: "plugin",
		pluginPackage: {
			root: declaration.root,
			packageName: declaration.packageName,
			pluginId: declaration.pluginId,
			publisher,
			version: manifest.plugin.version,
			description: declaration.description,
			essential: manifest.plugin.essential,
			workbench: manifest.plugin.workbench,
			requires: Object.fromEntries(manifest.plugin.requires),
			optional: Object.fromEntries(manifest.plugin.optional),
			entry: declaration.entry,
			migrations: migrations.value,
			client: client.value,
		},
	};
}

type Checked<Value> = {
	readonly value: Value;
	readonly problems: readonly string[];
};

async function checkManifest(declaration: PluginDeclaration): Promise<{
	readonly plugin?: Pick<
		ValidPlugin,
		"version" | "essential" | "workbench" | "requires" | "optional"
	>;
	readonly problems: readonly string[];
}> {
	const invalid = (problems: readonly string[]) => ({
		problems: [
			`plugin package ${quote(declaration.packageName)} has an invalid manifest: ${problems.join("; ")}`,
		],
	});
	let definition: unknown;
	try {
		definition = await importDefault(declaration.entry);
	} catch (error) {
		return invalid([
			`plugin entry failed to load (${summarize(describeThrown(error))})`,
		]);
	}
	const { migrations } = declaration;
	const validation = await validatePlugin(
		{
			declaredId: declaration.pluginId,
			version: declaration.version,
			definition,
			loadMigrations:
				migrations === undefined ? undefined : () => readMigrations(migrations),
		},
		BUILT_IN_CAPABILITIES,
	);
	return validation.valid
		? { plugin: validation.plugin, problems: [] }
		: invalid(validation.problems);
}

async function checkMigrations({
	packageName,
	migrations,
}: PluginDeclaration): Promise<Checked<readonly Migration[]>> {
	if (migrations === undefined) return { value: [], problems: [] };
	try {
		return { value: await readMigrations(migrations), problems: [] };
	} catch (error) {
		return {
			value: [],
			problems: [
				`the migrations of the plugin package ${quote(packageName)} in ${migrations} cannot be read: ${summarize(describeThrown(error))}`,
			],
		};
	}
}

async function checkClient({
	pluginId,
	client,
}: PluginDeclaration): Promise<Checked<CheckedPluginPackage["client"]>> {
	if (client === undefined) return { value: undefined, problems: [] };
	const invalid = (problem: string) => ({
		value: undefined,
		problems: [
			`the catalog of the plugin ${quote(pluginId)} in ${client.catalog} is invalid: ${problem}`,
		],
	});
	let catalog: unknown;
	try {
		catalog = await importDefault(client.catalog);
	} catch (error) {
		return invalid(summarize(describeThrown(error)));
	}
	const shaped = checkClientCatalog(catalog);
	return shaped.problem === undefined
		? { value: { entry: client.entry, catalog: shaped.catalog }, problems: [] }
		: invalid(shaped.problem);
}
