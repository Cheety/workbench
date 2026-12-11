import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginDiscovery, PluginPackage } from "./discovered-plugins.ts";
import { systemFailureReason } from "./failure-reason.ts";
import { isRecord } from "./is-record.ts";
import { readMigrations } from "./migration-files.ts";
import { isPluginId, type PluginId } from "./plugin-id.ts";

const PACKAGE_JSON = "package.json";

const NOTHING: PluginDiscovery = {
	packages: [],
	unreadable: [],
	rejected: [],
};

const NONE: PluginDeclarationRead = { kind: "none" };

export function discoverPluginPackages(
	packagesDirectory: string,
): () => Promise<PluginDiscovery> {
	return async () => {
		const entries = await readdir(packagesDirectory, { withFileTypes: true });
		const directories = entries
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.map((entry) => entry.name)
			.sort();
		const found = await Promise.all(
			directories.map((directory) =>
				readPluginPackage(join(packagesDirectory, directory)),
			),
		);
		return {
			packages: found.flatMap(({ packages }) => packages),
			unreadable: found.flatMap(({ unreadable }) => unreadable),
			rejected: [],
		};
	};
}

export async function readPluginPackage(
	root: string,
): Promise<PluginDiscovery> {
	const read = await readPluginDeclaration(root);
	switch (read.kind) {
		case "none":
			return NOTHING;
		case "unreadable":
			return {
				packages: [],
				unreadable: [{ directory: root, problem: read.problem }],
				rejected: [],
			};
		case "declared":
			return {
				packages: [pluginPackageOf(read.declaration)],
				unreadable: [],
				rejected: [],
			};
	}
}

export type PluginDeclaration = {
	readonly root: string;
	readonly packageName: string;
	readonly pluginId: PluginId;
	readonly version: unknown;
	readonly description: string | null;
	readonly entry: string;
	readonly migrations: string | undefined;
	readonly client:
		| { readonly entry: string; readonly catalog: string }
		| undefined;
};

export type PluginDeclarationRead =
	| { readonly kind: "declared"; readonly declaration: PluginDeclaration }
	| { readonly kind: "none" }
	| {
			readonly kind: "unreadable";
			readonly pluginId: PluginId | null;
			readonly problem: string;
	  };

export async function readPluginDeclaration(
	root: string,
): Promise<PluginDeclarationRead> {
	const file = Bun.file(join(root, PACKAGE_JSON));
	if (!(await file.exists())) return NONE;
	let packageJson: unknown;
	try {
		packageJson = await file.json();
	} catch (error) {
		return unreadable(
			null,
			error instanceof SyntaxError
				? `${PACKAGE_JSON} is not valid JSON`
				: `${PACKAGE_JSON} cannot be read (${systemFailureReason(error)})`,
		);
	}
	if (!isRecord(packageJson) || !isRecord(packageJson.workbench)) return NONE;
	const declared = packageJson.workbench.plugin;
	if (declared === undefined) return NONE;
	const {
		name: pluginId = undefined,
		entry = undefined,
		migrations = undefined,
		client = undefined,
		catalog = undefined,
	} = isRecord(declared) ? declared : {};
	if (!isPluginId(pluginId) || typeof entry !== "string") {
		return unreadable(
			isPluginId(pluginId) ? pluginId : null,
			'workbench.plugin must declare the plugin ID as "name" (publisher/name, such as "workbench/reference") and the "entry" path',
		);
	}
	const entryPath = pathInside(root, entry);
	if (entryPath === undefined) {
		return unreadable(
			pluginId,
			'workbench.plugin "entry" must be a relative path to a file inside the package',
		);
	}
	const migrationsPath =
		typeof migrations === "string" ? pathInside(root, migrations) : undefined;
	if (migrations !== undefined && migrationsPath === undefined) {
		return unreadable(
			pluginId,
			'workbench.plugin "migrations" must be a relative path to a directory inside the package',
		);
	}
	const clientEntry =
		typeof client === "string" ? pathInside(root, client) : undefined;
	if (client !== undefined && clientEntry === undefined) {
		return unreadable(
			pluginId,
			'workbench.plugin "client" must be a relative path to a file inside the package',
		);
	}
	const catalogPath =
		typeof catalog === "string" ? pathInside(root, catalog) : undefined;
	if (catalog !== undefined && catalogPath === undefined) {
		return unreadable(
			pluginId,
			'workbench.plugin "catalog" must be a relative path to a file inside the package',
		);
	}
	if ((clientEntry === undefined) !== (catalogPath === undefined)) {
		return unreadable(
			pluginId,
			'workbench.plugin must declare both "client" and "catalog" for a client part, or neither',
		);
	}
	return {
		kind: "declared",
		declaration: {
			root,
			packageName:
				typeof packageJson.name === "string" ? packageJson.name : root,
			pluginId,
			version: packageJson.version,
			description:
				typeof packageJson.description === "string"
					? packageJson.description
					: null,
			entry: entryPath,
			migrations: migrationsPath,
			client:
				clientEntry === undefined || catalogPath === undefined
					? undefined
					: { entry: clientEntry, catalog: catalogPath },
		},
	};
}

function pluginPackageOf(declaration: PluginDeclaration): PluginPackage {
	const { packageName, pluginId, version, entry, migrations, client } =
		declaration;
	return {
		packageName,
		pluginId,
		version,
		loadDefinition: () => importDefault(entry),
		...(migrations === undefined
			? {}
			: { loadMigrations: () => readMigrations(migrations) }),
		...(client === undefined
			? {}
			: { clientEntry: client.entry, clientCatalog: client.catalog }),
	};
}

export async function importDefault(file: string): Promise<unknown> {
	const module: unknown = await import(pathToFileURL(file).href);
	return isRecord(module) ? module.default : undefined;
}

function pathInside(root: string, path: string): string | undefined {
	if (isAbsolute(path)) return undefined;
	const resolved = resolve(root, path);
	const fromRoot = relative(resolve(root), resolved);
	const isInside =
		fromRoot !== "" &&
		fromRoot !== ".." &&
		!fromRoot.startsWith(`..${sep}`) &&
		!isAbsolute(fromRoot);
	return isInside ? resolved : undefined;
}

function unreadable(
	pluginId: PluginId | null,
	problem: string,
): PluginDeclarationRead {
	return { kind: "unreadable", pluginId, problem };
}
