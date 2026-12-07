import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ClientCatalogData,
	type PluginClient,
	shellCatalogOf,
} from "./client/client-catalog.ts";
import { POPOUT_PATH } from "./client/docking/popout.ts";
import { SHELL_MESSAGES } from "./client/messages.ts";
import { SHARED_CLIENT_MODULES } from "./client/shared-modules.ts";
import {
	SHELL_CACHE_PREFIX,
	SHELL_PATH,
	type ShellRelease,
	WEB_APP_MANIFEST_PATH,
} from "./client/shell-release.ts";
import {
	ASSET_PATH_PREFIX,
	CLIENT_ASSETS_DIRECTORY,
	CLIENT_CATALOGS_FILE,
	CLIENT_INDEX_FILE,
	CLIENT_SERVICE_WORKER_FILE,
	CLIENT_WEB_APP_MANIFEST_FILE,
} from "./client-assets.ts";
import { describeThrown, summarize } from "./failure-reason.ts";
import { isRecord } from "./is-record.ts";
import type { PluginPackage } from "./kernel.ts";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import { quote } from "./quote.ts";

const SHELL_DIRECTORY = join(import.meta.dir, "client");

const SHELL_START = join(SHELL_DIRECTORY, "start-shell.tsx");

const SHELL_ENTRY_NAME = "shell";

/** Runs in the head before the first paint, so it is a classic script, not a module. */
const THEME_HINT = join(SHELL_DIRECTORY, "theme-hint.ts");

const SERVICE_WORKER = join(SHELL_DIRECTORY, "service-worker.ts");

const ICON_SIZES = [192, 512] as const;

const WEB_APP_MANIFEST_LOCALE = "en";

const DESIGN_SYSTEM_STYLES = Bun.resolveSync(
	"@workbench/ui/styles.css",
	import.meta.dir,
);

const DOCKING_STYLES = Bun.resolveSync(
	"dockview-react/dist/styles/dockview.css",
	import.meta.dir,
);

const DOCKING_THEME = join(SHELL_DIRECTORY, "docking", "docking-theme.css");

const TAILWIND_CLI = join(
	dirname(Bun.resolveSync("@tailwindcss/cli/package.json", import.meta.dir)),
	"dist",
	"index.mjs",
);

const ASSET_NAME = "[name]-[hash].[ext]";

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export class ClientBuildError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`the client could not be built: ${problems.join("; ")}`);
		this.name = "ClientBuildError";
		this.problems = problems;
	}
}

export type ClientBuildOptions = {
	readonly packagesDirectory: string;
	readonly outputDirectory: string;
};

type ClientPart = {
	readonly plugin: string;
	readonly entry: string;
	readonly catalog: string;
};

export async function buildClient(
	options: ClientBuildOptions,
): Promise<ShellRelease> {
	const parts = await clientPartsIn(options.packagesDirectory);
	const assetsDirectory = join(
		options.outputDirectory,
		CLIENT_ASSETS_DIRECTORY,
	);
	await rm(options.outputDirectory, { recursive: true, force: true });
	await mkdir(assetsDirectory, { recursive: true });
	const sources = await mkdtemp(join(tmpdir(), "workbench-client-build-"));
	try {
		const catalogs = await readCatalogs(parts, sources);
		const scripts = await bundleScripts(parts, sources, assetsDirectory);
		const themeHint = await bundleThemeHint(assetsDirectory);
		const stylesheet = await bundleStyles(parts, sources, assetsDirectory);
		const icons = await copyIcons(assetsDirectory);
		const page = shellPage({
			script: scripts.shellEntry,
			themeHint,
			stylesheet,
			importMap: scripts.importMap,
		});
		const webAppManifest = webAppManifestOf(icons);
		await Bun.write(join(options.outputDirectory, CLIENT_INDEX_FILE), page);
		await Bun.write(
			join(options.outputDirectory, CLIENT_WEB_APP_MANIFEST_FILE),
			webAppManifest,
		);
		await Bun.write(
			join(options.outputDirectory, CLIENT_CATALOGS_FILE),
			JSON.stringify(servedCatalogs(catalogs, scripts.pluginEntries)),
		);
		const release = await releaseOf({
			page,
			webAppManifest,
			assetsDirectory,
			shellAssets: [
				...scripts.shellFiles,
				...scripts.sharedFiles,
				themeHint,
				stylesheet,
				...icons.map(({ name }) => name),
			],
		});
		await bundleServiceWorker(release, sources, options.outputDirectory);
		return release;
	} finally {
		await rm(sources, { recursive: true, force: true });
	}
}

async function clientPartsIn(
	packagesDirectory: string,
): Promise<readonly ClientPart[]> {
	const { packages, unreadable } =
		await discoverPluginPackages(packagesDirectory)();
	const problems = unreadable.map(
		({ directory, problem }) => `${directory}: ${problem}`,
	);
	const parts = packages.flatMap(clientPartOf);
	for (const { plugin } of parts)
		if (parts.filter((part) => part.plugin === plugin).length > 1)
			problems.push(`several packages declare the plugin ${quote(plugin)}`);
	if (problems.length > 0) throw new ClientBuildError([...new Set(problems)]);
	return parts;
}

function clientPartOf(pluginPackage: PluginPackage): ClientPart[] {
	const { pluginId, clientEntry, clientCatalog } = pluginPackage;
	return clientEntry === undefined
		? []
		: [{ plugin: pluginId, entry: clientEntry, catalog: clientCatalog }];
}

async function readCatalogs(
	parts: readonly ClientPart[],
	sources: string,
): Promise<ReadonlyMap<string, ClientCatalogData>> {
	if (parts.length === 0) return new Map();
	const catalogsDirectory = join(sources, "catalogs");
	const shims = await Promise.all(
		parts.map(async ({ catalog }, index) => {
			const shim = join(sources, `catalog-${index}.ts`);
			await Bun.write(
				shim,
				`export { default } from ${JSON.stringify(catalog)};\n`,
			);
			return shim;
		}),
	);
	const build = await Bun.build({
		entrypoints: shims,
		outdir: catalogsDirectory,
		target: "bun",
		format: "esm",
		naming: { entry: "[name].[ext]" },
		throw: false,
	});
	if (!build.success)
		throw new ClientBuildError(build.logs.map((log) => String(log)));
	const problems: string[] = [];
	const catalogs = new Map<string, ClientCatalogData>();
	for (const [index, part] of parts.entries()) {
		const read = await readCatalog(
			join(catalogsDirectory, `catalog-${index}.js`),
		);
		if (read.problem !== undefined) {
			problems.push(catalogProblem(part, read.problem));
			continue;
		}
		const shaped = shellCatalogOf(read.catalog);
		if (shaped.problem === undefined) catalogs.set(part.plugin, shaped.catalog);
		else problems.push(catalogProblem(part, shaped.problem));
	}
	if (problems.length > 0) throw new ClientBuildError(problems);
	return catalogs;
}

type ReadCatalog =
	| { readonly catalog: unknown; readonly problem?: undefined }
	| { readonly catalog?: undefined; readonly problem: string };

async function readCatalog(bundle: string): Promise<ReadCatalog> {
	try {
		const module: unknown = await import(pathToFileURL(bundle).href);
		return { catalog: isRecord(module) ? module.default : undefined };
	} catch (error) {
		return { problem: summarize(describeThrown(error)) };
	}
}

function catalogProblem({ plugin, catalog }: ClientPart, problem: string) {
	return `the catalog of the plugin ${quote(plugin)} in ${catalog} is invalid: ${problem}`;
}

function servedCatalogs(
	catalogs: ReadonlyMap<string, ClientCatalogData>,
	pluginEntries: ReadonlyMap<string, string>,
): Readonly<Record<string, PluginClient>> {
	return Object.fromEntries(
		[...catalogs].flatMap(([plugin, catalog]) => {
			const chunk = pluginEntries.get(plugin);
			return chunk === undefined
				? []
				: [[plugin, { catalog, chunk: `${ASSET_PATH_PREFIX}${chunk}` }]];
		}),
	);
}

type BundledScripts = {
	readonly shellEntry: string;
	readonly shellFiles: readonly string[];
	readonly importMap: Readonly<Record<string, string>>;
	readonly sharedFiles: readonly string[];
	readonly pluginEntries: ReadonlyMap<string, string>;
};

async function bundleScripts(
	parts: readonly ClientPart[],
	sources: string,
	assetsDirectory: string,
): Promise<BundledScripts> {
	const entry = join(sources, `${SHELL_ENTRY_NAME}.ts`);
	await Bun.write(entry, shellEntry());
	const shared = await writeSharedEntries(sources);
	const build = await Bun.build({
		entrypoints: [
			entry,
			...shared.map((module) => module.entry),
			...parts.map((part) => part.entry),
		],
		outdir: assetsDirectory,
		target: "browser",
		format: "esm",
		splitting: true,
		minify: true,
		metafile: true,
		naming: { entry: ASSET_NAME, chunk: ASSET_NAME, asset: ASSET_NAME },
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		throw: false,
	});
	if (!build.success)
		throw new ClientBuildError(build.logs.map((log) => String(log)));
	if (build.metafile === undefined)
		throw new ClientBuildError(["the bundle has no metafile"]);
	const { outputs } = build.metafile;
	const outputOf = (source: string): string | undefined =>
		Object.entries(outputs).find(
			([, output]) =>
				output.entryPoint !== undefined &&
				resolve(output.entryPoint) === resolve(source),
		)?.[0];
	const shell = outputOf(entry);
	if (shell === undefined)
		throw new ClientBuildError(["the bundle has no entry point"]);
	const importMap: Record<string, string> = {};
	const sharedFiles: string[] = [];
	for (const module of shared) {
		const output = outputOf(module.entry);
		if (output === undefined)
			throw new ClientBuildError([
				`the bundle has no entry point for the shared module ${quote(module.specifier)}`,
			]);
		importMap[module.specifier] = `${ASSET_PATH_PREFIX}${assetName(output)}`;
		sharedFiles.push(...staticImportClosure(outputs, output).map(assetName));
	}
	const pluginEntries = new Map<string, string>();
	for (const part of parts) {
		const output = outputOf(part.entry);
		if (output === undefined)
			throw new ClientBuildError([
				`the bundle has no entry point for the client part of ${quote(part.plugin)}`,
			]);
		pluginEntries.set(part.plugin, assetName(output));
	}
	return {
		shellEntry: assetName(shell),
		shellFiles: staticImportClosure(outputs, shell).map(assetName),
		importMap,
		sharedFiles,
		pluginEntries,
	};
}

type SharedEntry = { readonly specifier: string; readonly entry: string };

/**
 * One entry per shared module that re-exports it by name: Bun drops the named
 * exports of a CommonJS module such as react behind `export *`.
 */
async function writeSharedEntries(
	sources: string,
): Promise<readonly SharedEntry[]> {
	return Promise.all(
		SHARED_CLIENT_MODULES.map(async (specifier) => {
			const resolved = JSON.stringify(
				Bun.resolveSync(specifier, import.meta.dir),
			);
			const module: unknown = await import(specifier);
			const names = Object.keys(isRecord(module) ? module : {});
			const named = names.filter(
				(name) => name !== "default" && IDENTIFIER.test(name),
			);
			const entry = join(
				sources,
				`${specifier.replace(/^@/, "").replace(/[^a-z0-9]+/g, "-")}.ts`,
			);
			await Bun.write(
				entry,
				[
					`export { ${named.join(", ")} } from ${resolved};`,
					...(names.includes("default")
						? [`export { default } from ${resolved};`]
						: []),
					"",
				].join("\n"),
			);
			return { specifier, entry };
		}),
	);
}

type MetafileOutputs = Readonly<
	Record<
		string,
		{ readonly imports: readonly { path: string; kind: string }[] }
	>
>;

function staticImportClosure(
	outputs: MetafileOutputs,
	start: string,
): readonly string[] {
	const reached = new Set<string>();
	const pending = [start];
	for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
		if (reached.has(path)) continue;
		reached.add(path);
		for (const imported of outputs[path]?.imports ?? [])
			if (imported.kind !== "dynamic-import") pending.push(imported.path);
	}
	return [...reached];
}

function assetName(output: string): string {
	return output.replace(/^\.\//, "");
}

async function bundleThemeHint(assetsDirectory: string): Promise<string> {
	const build = await Bun.build({
		entrypoints: [THEME_HINT],
		outdir: assetsDirectory,
		target: "browser",
		format: "iife",
		minify: true,
		naming: { entry: ASSET_NAME },
		throw: false,
	});
	if (!build.success)
		throw new ClientBuildError(build.logs.map((log) => String(log)));
	const [hint] = build.outputs;
	if (hint === undefined)
		throw new ClientBuildError(["the theme hint has no bundle"]);
	return hint.path.slice(assetsDirectory.length + 1);
}

function shellEntry(): string {
	return [
		`import { startShell } from ${JSON.stringify(SHELL_START)};`,
		"startShell();",
		"",
	].join("\n");
}

async function bundleStyles(
	parts: readonly ClientPart[],
	sources: string,
	assetsDirectory: string,
): Promise<string> {
	const input = join(sources, `${SHELL_ENTRY_NAME}.css`);
	const output = join(assetsDirectory, `${SHELL_ENTRY_NAME}.css`);
	await Bun.write(
		input,
		[
			`@import ${JSON.stringify(DOCKING_STYLES)} layer(components);`,
			`@import ${JSON.stringify(DESIGN_SYSTEM_STYLES)};`,
			`@import ${JSON.stringify(DOCKING_THEME)};`,
			`@source ${JSON.stringify(SHELL_DIRECTORY)};`,
			...parts.map(({ entry }) => `@source ${JSON.stringify(dirname(entry))};`),
			"",
		].join("\n"),
	);
	const tailwind = Bun.spawn(
		[
			process.execPath,
			TAILWIND_CLI,
			"--input",
			input,
			"--output",
			output,
			"--minify",
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [exitCode, stderr] = await Promise.all([
		tailwind.exited,
		new Response(tailwind.stderr).text(),
	]);
	if (exitCode !== 0)
		throw new ClientBuildError([
			`tailwindcss exited with ${exitCode}: ${stderr}`,
		]);
	const hash = Bun.hash(await Bun.file(output).arrayBuffer()).toString(36);
	const name = `${SHELL_ENTRY_NAME}-${hash}.css`;
	await rename(output, join(assetsDirectory, name));
	return name;
}

type Icon = { readonly size: number; readonly name: string };

async function copyIcons(assetsDirectory: string): Promise<readonly Icon[]> {
	return Promise.all(
		ICON_SIZES.map(async (size) => {
			const content = await Bun.file(
				join(SHELL_DIRECTORY, "icons", `icon-${size}.png`),
			).arrayBuffer();
			const name = `icon-${size}-${Bun.hash(content).toString(36)}.png`;
			await Bun.write(join(assetsDirectory, name), content);
			return { size, name };
		}),
	);
}

function webAppManifestOf(icons: readonly Icon[]): string {
	const name = SHELL_MESSAGES[WEB_APP_MANIFEST_LOCALE].documentTitle;
	return JSON.stringify({
		id: SHELL_PATH,
		name,
		short_name: name,
		lang: WEB_APP_MANIFEST_LOCALE,
		start_url: SHELL_PATH,
		scope: SHELL_PATH,
		display: "standalone",
		background_color: "#ffffff",
		icons: icons.map(({ size, name: file }) => ({
			src: `${ASSET_PATH_PREFIX}${file}`,
			sizes: `${size}x${size}`,
			type: "image/png",
		})),
	});
}

type ReleaseFiles = {
	readonly page: string;
	readonly webAppManifest: string;
	readonly assetsDirectory: string;
	readonly shellAssets: readonly string[];
};

async function releaseOf({
	page,
	webAppManifest,
	assetsDirectory,
	shellAssets,
}: ReleaseFiles): Promise<ShellRelease> {
	const assets = (await readdir(assetsDirectory)).sort();
	const hash = Bun.hash([page, webAppManifest, ...assets].join("\n")).toString(
		36,
	);
	const isShellAsset: ReadonlySet<string> = new Set(shellAssets);
	const pathOf = (asset: string) => `${ASSET_PATH_PREFIX}${asset}`;
	return {
		cache: `${SHELL_CACHE_PREFIX}${hash}`,
		pages: [SHELL_PATH, POPOUT_PATH],
		files: [
			WEB_APP_MANIFEST_PATH,
			...assets.filter((asset) => isShellAsset.has(asset)).map(pathOf),
		],
		pluginFiles: assets.filter((asset) => !isShellAsset.has(asset)).map(pathOf),
	};
}

async function bundleServiceWorker(
	release: ShellRelease,
	sources: string,
	outputDirectory: string,
): Promise<void> {
	const entry = join(sources, "service-worker-entry.ts");
	await Bun.write(
		entry,
		[
			`import { serveShell } from ${JSON.stringify(SERVICE_WORKER)};`,
			`serveShell(self, ${JSON.stringify(release)});`,
			"",
		].join("\n"),
	);
	const build = await Bun.build({
		entrypoints: [entry],
		outdir: outputDirectory,
		target: "browser",
		format: "iife",
		minify: true,
		naming: { entry: CLIENT_SERVICE_WORKER_FILE },
		throw: false,
	});
	if (!build.success)
		throw new ClientBuildError(build.logs.map((log) => String(log)));
}

type ShellAssets = {
	readonly script: string;
	readonly themeHint: string;
	readonly stylesheet: string;
	readonly importMap: Readonly<Record<string, string>>;
};

function shellPage({
	script,
	themeHint,
	stylesheet,
	importMap,
}: ShellAssets): string {
	const assets = `/${CLIENT_ASSETS_DIRECTORY}`;
	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		"<title></title>",
		`<link rel="manifest" href="${WEB_APP_MANIFEST_PATH}">`,
		`<script src="${assets}/${themeHint}"></script>`,
		`<link rel="stylesheet" href="${assets}/${stylesheet}">`,
		`<script type="importmap">${JSON.stringify({ imports: importMap })}</script>`,
		`<script type="module" src="${assets}/${script}"></script>`,
		"</head>",
		"<body>",
		'<div id="root"></div>',
		"</body>",
		"</html>",
		"",
	].join("\n");
}
