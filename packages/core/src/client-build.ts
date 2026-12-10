import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
	CLIENT_INDEX_FILE,
	CLIENT_SERVICE_WORKER_FILE,
	CLIENT_WEB_APP_MANIFEST_FILE,
} from "./client-assets.ts";
import { isRecord } from "./is-record.ts";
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

type ClientBuildFailure = {
	readonly built: false;
	readonly problems: readonly string[];
};

export type ClientBuild =
	| { readonly built: true; readonly release: ShellRelease }
	| ClientBuildFailure;

function failed(problems: readonly string[]): ClientBuildFailure {
	return { built: false, problems };
}

export type ClientBuildOptions = {
	readonly outputDirectory: string;
};

export async function buildClient(
	options: ClientBuildOptions,
): Promise<ClientBuild> {
	const assetsDirectory = join(
		options.outputDirectory,
		CLIENT_ASSETS_DIRECTORY,
	);
	await rm(options.outputDirectory, { recursive: true, force: true });
	await mkdir(assetsDirectory, { recursive: true });
	const sources = await mkdtemp(join(tmpdir(), "workbench-client-build-"));
	try {
		const scripts = await bundleScripts(sources, assetsDirectory);
		if (!scripts.built) return scripts;
		const themeHint = await bundleThemeHint(assetsDirectory);
		if (!themeHint.built) return themeHint;
		const stylesheet = await bundleStyles(sources, assetsDirectory);
		if (!stylesheet.built) return stylesheet;
		const icons = await copyIcons(assetsDirectory);
		const page = shellPage({
			script: scripts.shellEntry,
			themeHint: themeHint.asset,
			stylesheet: stylesheet.asset,
			importMap: scripts.importMap,
		});
		const webAppManifest = webAppManifestOf(icons);
		await Bun.write(join(options.outputDirectory, CLIENT_INDEX_FILE), page);
		await Bun.write(
			join(options.outputDirectory, CLIENT_WEB_APP_MANIFEST_FILE),
			webAppManifest,
		);
		const release = await releaseOf({ page, webAppManifest, assetsDirectory });
		const serviceWorker = await bundleServiceWorker(
			release,
			sources,
			options.outputDirectory,
		);
		if (!serviceWorker.built) return serviceWorker;
		return { built: true, release };
	} finally {
		await rm(sources, { recursive: true, force: true });
	}
}

type BundledScripts =
	| {
			readonly built: true;
			readonly shellEntry: string;
			readonly importMap: Readonly<Record<string, string>>;
	  }
	| ClientBuildFailure;

type BundledAsset =
	| { readonly built: true; readonly asset: string }
	| ClientBuildFailure;

type BundledServiceWorker = { readonly built: true } | ClientBuildFailure;

async function bundleScripts(
	sources: string,
	assetsDirectory: string,
): Promise<BundledScripts> {
	const entry = join(sources, `${SHELL_ENTRY_NAME}.ts`);
	await Bun.write(entry, shellEntry());
	const shared = await writeSharedEntries(sources);
	const build = await Bun.build({
		entrypoints: [entry, ...shared.map((module) => module.entry)],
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
	if (!build.success) return failed(build.logs.map((log) => String(log)));
	if (build.metafile === undefined)
		return failed(["the bundle has no metafile"]);
	const { outputs } = build.metafile;
	const outputOf = (source: string): string | undefined =>
		Object.entries(outputs).find(
			([, output]) =>
				output.entryPoint !== undefined &&
				resolve(output.entryPoint) === resolve(source),
		)?.[0];
	const shell = outputOf(entry);
	if (shell === undefined) return failed(["the bundle has no entry point"]);
	const importMap: Record<string, string> = {};
	for (const module of shared) {
		const output = outputOf(module.entry);
		if (output === undefined)
			return failed([
				`the bundle has no entry point for the shared module ${quote(module.specifier)}`,
			]);
		importMap[module.specifier] = `${ASSET_PATH_PREFIX}${assetName(output)}`;
	}
	return { built: true, shellEntry: assetName(shell), importMap };
}

type SharedEntry = { readonly specifier: string; readonly entry: string };

async function writeSharedEntries(
	sources: string,
): Promise<readonly SharedEntry[]> {
	const allShared = SHARED_CLIENT_MODULES.map(
		(specifier) =>
			`import ${JSON.stringify(Bun.resolveSync(specifier, import.meta.dir))};`,
	);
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
					...allShared,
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

function assetName(output: string): string {
	return output.replace(/^\.\//, "");
}

async function bundleThemeHint(assetsDirectory: string): Promise<BundledAsset> {
	const build = await Bun.build({
		entrypoints: [THEME_HINT],
		outdir: assetsDirectory,
		target: "browser",
		format: "iife",
		minify: true,
		naming: { entry: ASSET_NAME },
		throw: false,
	});
	if (!build.success) return failed(build.logs.map((log) => String(log)));
	const [hint] = build.outputs;
	if (hint === undefined) return failed(["the theme hint has no bundle"]);
	return { built: true, asset: hint.path.slice(assetsDirectory.length + 1) };
}

function shellEntry(): string {
	return [
		`import { startShell } from ${JSON.stringify(SHELL_START)};`,
		"startShell();",
		"",
	].join("\n");
}

async function bundleStyles(
	sources: string,
	assetsDirectory: string,
): Promise<BundledAsset> {
	const input = join(sources, `${SHELL_ENTRY_NAME}.css`);
	const output = join(assetsDirectory, `${SHELL_ENTRY_NAME}.css`);
	await Bun.write(
		input,
		[
			`@import ${JSON.stringify(DOCKING_STYLES)} layer(components);`,
			`@import ${JSON.stringify(DESIGN_SYSTEM_STYLES)};`,
			`@import ${JSON.stringify(DOCKING_THEME)};`,
			`@source ${JSON.stringify(SHELL_DIRECTORY)};`,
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
		return failed([`tailwindcss exited with ${exitCode}: ${stderr}`]);
	const hash = Bun.hash(await Bun.file(output).arrayBuffer()).toString(36);
	const name = `${SHELL_ENTRY_NAME}-${hash}.css`;
	await rename(output, join(assetsDirectory, name));
	return { built: true, asset: name };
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
): Promise<BundledServiceWorker> {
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
	if (!build.success) return failed(build.logs.map((log) => String(log)));
	return { built: true };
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
