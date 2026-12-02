import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { POPOUT_PATH } from "./client/docking/popout.ts";
import { SHELL_MESSAGES } from "./client/messages.ts";
import {
	SHELL_CACHE_PREFIX,
	SHELL_PATH,
	type ShellRelease,
	WEB_APP_MANIFEST_PATH,
} from "./client/shell-release.ts";
import {
	ASSET_PATH_PREFIX,
	CLIENT_ASSETS_DIRECTORY,
	CLIENT_INDEX_FILE,
	CLIENT_SERVICE_WORKER_FILE,
	CLIENT_WEB_APP_MANIFEST_FILE,
} from "./client-assets.ts";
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

/** A web app manifest has one language; it takes the texts of the shell in this one. */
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

type ClientPart = { readonly plugin: string; readonly entry: string };

export async function buildClient(options: ClientBuildOptions): Promise<void> {
	const parts = await clientPartsIn(options.packagesDirectory);
	const assetsDirectory = join(
		options.outputDirectory,
		CLIENT_ASSETS_DIRECTORY,
	);
	await rm(options.outputDirectory, { recursive: true, force: true });
	await mkdir(assetsDirectory, { recursive: true });
	const sources = await mkdtemp(join(tmpdir(), "workbench-client-build-"));
	try {
		const script = await bundleScripts(parts, sources, assetsDirectory);
		const themeHint = await bundleThemeHint(assetsDirectory);
		const stylesheet = await bundleStyles(parts, sources, assetsDirectory);
		const icons = await copyIcons(assetsDirectory);
		const page = shellPage({ script, themeHint, stylesheet });
		const webAppManifest = webAppManifestOf(icons);
		await Bun.write(join(options.outputDirectory, CLIENT_INDEX_FILE), page);
		await Bun.write(
			join(options.outputDirectory, CLIENT_WEB_APP_MANIFEST_FILE),
			webAppManifest,
		);
		await bundleServiceWorker(
			await releaseOf({ page, webAppManifest, assetsDirectory }),
			sources,
			options.outputDirectory,
		);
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
	const { pluginName, clientEntry } = pluginPackage;
	return clientEntry === undefined
		? []
		: [{ plugin: pluginName, entry: clientEntry }];
}

async function bundleScripts(
	parts: readonly ClientPart[],
	sources: string,
	assetsDirectory: string,
): Promise<string> {
	const entry = join(sources, `${SHELL_ENTRY_NAME}.ts`);
	await Bun.write(entry, shellEntry(parts));
	const build = await Bun.build({
		entrypoints: [entry],
		outdir: assetsDirectory,
		target: "browser",
		format: "esm",
		splitting: true,
		minify: true,
		naming: { entry: ASSET_NAME, chunk: ASSET_NAME, asset: ASSET_NAME },
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		throw: false,
	});
	if (!build.success)
		throw new ClientBuildError(build.logs.map((log) => String(log)));
	const script = build.outputs.find(({ kind }) => kind === "entry-point");
	if (script === undefined)
		throw new ClientBuildError(["the bundle has no entry point"]);
	return script.path.slice(assetsDirectory.length + 1);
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

function shellEntry(parts: readonly ClientPart[]): string {
	const loaders = parts.map(
		({ plugin, entry }) =>
			`\t${JSON.stringify(plugin)}: () => import(${JSON.stringify(entry)}),`,
	);
	return [
		`import { startShell } from ${JSON.stringify(SHELL_START)};`,
		"startShell({",
		...loaders,
		"});",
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
};

/** Names the cache after the content, since the names of the assets carry their hashes. */
async function releaseOf({
	page,
	webAppManifest,
	assetsDirectory,
}: ReleaseFiles): Promise<ShellRelease> {
	const assets = (await readdir(assetsDirectory)).sort();
	const hash = Bun.hash([page, webAppManifest, ...assets].join("\n")).toString(
		36,
	);
	return {
		cache: `${SHELL_CACHE_PREFIX}${hash}`,
		pages: [SHELL_PATH, POPOUT_PATH],
		files: [
			WEB_APP_MANIFEST_PATH,
			...assets.map((asset) => `${ASSET_PATH_PREFIX}${asset}`),
		],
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
};

function shellPage({ script, themeHint, stylesheet }: ShellAssets): string {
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
		`<script type="module" src="${assets}/${script}"></script>`,
		"</head>",
		"<body>",
		'<div id="root"></div>',
		"</body>",
		"</html>",
		"",
	].join("\n");
}
