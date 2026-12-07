import {
	type ClientCatalogData,
	shellCatalogOf,
} from "./client/client-catalog.ts";
import { describeThrown, summarize } from "./failure-reason.ts";
import { readMigrations } from "./migration-files.ts";
import {
	importDefault,
	type PluginDeclaration,
	readPluginDeclaration,
} from "./plugin-discovery.ts";
import { pluginId, pluginIdParts } from "./plugin-id.ts";
import { BUILT_IN_CAPABILITIES, validatePlugin } from "./plugin-manifest.ts";
import { quote } from "./quote.ts";
import type { Migration } from "./schema-migrations.ts";

/** A plugin package whose manifest and catalog passed the same checks the kernel and the shell apply. */
export type CheckedPluginPackage = {
	/** Absolute path of the directory with the `package.json`. */
	readonly root: string;
	readonly packageName: string;
	readonly pluginId: string;
	/** The Herausgeber, the first part of the plugin ID. */
	readonly publisher: string;
	/** SemVer version from the `package.json` of the plugin package. */
	readonly version: string;
	/** Absolute path of the server entry. */
	readonly entry: string;
	/** In the order the kernel applies them. */
	readonly migrations: readonly Migration[];
	readonly client:
		| {
				/** Absolute path of the client entry. */
				readonly entry: string;
				/** The catalog as the shell receives it, texts the catalog names only. */
				readonly catalog: ClientCatalogData;
		  }
		| undefined;
};

export type PluginPackageCheck =
	| { readonly kind: "plugin"; readonly pluginPackage: CheckedPluginPackage }
	| { readonly kind: "not_a_plugin" }
	| { readonly kind: "invalid"; readonly problems: readonly string[] };

/**
 * Checks the plugin package in `root` the way an instance would before it activates the plugin:
 * the declaration in `package.json`, the manifest of the server entry against the capabilities
 * every instance offers, the names of its migrations and its catalog. Runs the server entry and
 * the catalog module, never the client code.
 */
export async function checkPluginPackage(
	root: string,
): Promise<PluginPackageCheck> {
	const read = await readPluginDeclaration(root);
	switch (read.kind) {
		case "none":
			return { kind: "not_a_plugin" };
		case "unreadable":
			return { kind: "invalid", problems: [`${root}: ${read.problem}`] };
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
	if (manifest.version === undefined || problems.length > 0)
		return { kind: "invalid", problems };
	return {
		kind: "plugin",
		pluginPackage: {
			root: declaration.root,
			packageName: declaration.packageName,
			pluginId: declaration.pluginId,
			publisher: pluginIdParts(pluginId(declaration.pluginId)).publisher,
			version: manifest.version,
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
	readonly version?: string;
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
		? { version: validation.plugin.version, problems: [] }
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
	const shaped = shellCatalogOf(catalog);
	return shaped.problem === undefined
		? { value: { entry: client.entry, catalog: shaped.catalog }, problems: [] }
		: invalid(shaped.problem);
}
