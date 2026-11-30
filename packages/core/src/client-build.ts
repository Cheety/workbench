import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLIENT_ASSETS_DIRECTORY, CLIENT_INDEX_FILE } from "./client-assets.ts";
import type { PluginPackage } from "./kernel.ts";
import { discoverPluginPackages } from "./plugin-discovery.ts";
import { quote } from "./quote.ts";

const SHELL_DIRECTORY = join(import.meta.dir, "client");

const SHELL_START = join(SHELL_DIRECTORY, "start-shell.tsx");

const SHELL_ENTRY_NAME = "shell";

const DESIGN_SYSTEM_STYLES = Bun.resolveSync(
	"@workbench/ui/styles.css",
	import.meta.dir,
);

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

/**
 * Bundles the shell with the client parts of all plugin packages into the
 * output directory, replacing what it held: `index.html` and the hashed
 * scripts and the stylesheet under `assets/`, which `loadClientAssets()`
 * reads. The shell loads the client part of a plugin only while it is active.
 */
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
		const stylesheet = await bundleStyles(parts, sources, assetsDirectory);
		await Bun.write(
			join(options.outputDirectory, CLIENT_INDEX_FILE),
			shellPage(script, stylesheet),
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
			`@import ${JSON.stringify(DESIGN_SYSTEM_STYLES)};`,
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

function shellPage(script: string, stylesheet: string): string {
	const assets = `/${CLIENT_ASSETS_DIRECTORY}`;
	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1">',
		"<title>Workbench</title>",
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
