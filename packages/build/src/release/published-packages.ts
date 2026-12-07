import { chmod, cp, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, parse, relative, resolve } from "node:path";
import { z } from "zod";

/** The workspace packages that appear in GitHub Packages (ADR-0058). */
export const PUBLISHED_PACKAGES = ["sdk", "ui", "build"] as const;

export type PublishedPackageName = (typeof PUBLISHED_PACKAGES)[number];

const PACKAGE_REGISTRY = "https://npm.pkg.github.com";

const PUBLISHED_SCOPE = "@cheety";

const WORKSPACE_SCOPE = "@workbench";

const REPOSITORY_URL = "git+https://github.com/Cheety/workbench.git";

const WORKSPACE_PROTOCOL = "workspace:";

const PACKAGES_DIRECTORY = resolve(import.meta.dir, "..", "..", "..");

const LICENSE_FILE = join(PACKAGES_DIRECTORY, "..", "LICENSE");

const BUNDLE_DIRECTORY = "dist";

const TEST_FILE = /\.test\.tsx?$/;

const RELEASE_TAG = /^([a-z]+)-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

const PUBLISHED_ALIAS = /^npm:(@cheety\/workbench-[a-z]+)@\^(.+)$/;

/**
 * How a package reaches its users: as TypeScript sources that the instance and
 * the build tool bundle with Bun, or as a CLI bundled together with the
 * unpublished workspace packages it imports.
 */
const CONTENTS: Readonly<
	Record<PublishedPackageName, "sources" | "bundled_cli">
> = {
	sdk: "sources",
	ui: "sources",
	build: "bundled_cli",
};

const dependencyMapSchema = z.record(z.string(), z.string());

const workspaceManifestSchema = z.object({
	name: z.string(),
	version: z.string(),
	exports: z.record(z.string(), z.string()).optional(),
	bin: z.record(z.string(), z.string()).optional(),
	dependencies: dependencyMapSchema.optional(),
});

type WorkspaceManifest = z.infer<typeof workspaceManifestSchema>;

export type PublishedManifest = {
	readonly name: string;
	readonly version: string;
	readonly license: string;
	readonly repository: {
		readonly type: "git";
		readonly url: string;
		readonly directory: string;
	};
	readonly publishConfig: { readonly registry: string };
	readonly type: "module";
	readonly exports?: Readonly<Record<string, string>>;
	readonly bin?: Readonly<Record<string, string>>;
	readonly dependencies: Readonly<Record<string, string>>;
};

export type PackedPackage = {
	readonly file: string;
	readonly manifest: PublishedManifest;
};

/** The dist-tag a version is published under; a plain install takes `latest`. */
export type DistTag = "latest" | "next";

export type PackageRelease = {
	readonly name: PublishedPackageName;
	readonly version: string;
	readonly distTag: DistTag;
};

/** Where published packages are looked up; `timeoutMs` bounds each request. */
export type PackageRegistry = {
	readonly url: string;
	readonly token: string | undefined;
	readonly timeoutMs: number;
};

const packedManifestSchema = z.object({
	name: z.string(),
	dependencies: dependencyMapSchema.optional(),
});

const packumentSchema = z.object({
	versions: z.record(z.string(), z.unknown()),
});

export class PackError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PackError";
	}
}

/**
 * Reads a tag `<package>-v<version>` and checks that the package is published
 * and that its package.json carries the version. Throws a {@link PackError}
 * otherwise.
 */
export async function releaseOfTag(tag: string): Promise<PackageRelease> {
	const match = RELEASE_TAG.exec(tag);
	const [, name, version] = match ?? [];
	if (name === undefined || version === undefined)
		throw new PackError(
			`the tag ${JSON.stringify(tag)} is not of the form <package>-v<version>`,
		);
	if (!isPublished(name))
		throw new PackError(
			`the tag ${JSON.stringify(tag)} names ${JSON.stringify(name)}, which is not one of the published packages ${PUBLISHED_PACKAGES.join(", ")}`,
		);
	const manifest = await workspaceManifestOf(name);
	if (manifest.version !== version)
		throw new PackError(
			`the tag ${JSON.stringify(tag)} names version ${version}, but packages/${name}/package.json carries ${manifest.version}`,
		);
	return { name, version, distTag: distTagOf(version) };
}

/**
 * Publishes a pre-release (`1.2.3-rc.1`) under `next`, so a plain install
 * keeps taking the latest release, and a release under `latest`.
 */
export function distTagOf(version: string): DistTag {
	return version.includes("-") ? "next" : "latest";
}

/**
 * Packs a workspace package under its published name into `destination` and
 * returns the path of the tarball. Workspace dependencies become npm aliases
 * on the published packages; the build tool inlines the unpublished workspace
 * packages it imports (the Core) into its CLI. Throws a {@link PackError} if a
 * package depends on or imports something its published manifest lacks.
 */
export async function packPublishedPackage(
	name: PublishedPackageName,
	destination: string,
): Promise<PackedPackage> {
	const manifest = await workspaceManifestOf(name);
	const staging = await mkdtemp(join(tmpdir(), `workbench-pack-${name}-`));
	try {
		const published = await stagePackage(name, manifest, staging);
		await Bun.write(
			join(staging, "package.json"),
			`${JSON.stringify(published, null, "\t")}\n`,
		);
		await mkdir(destination, { recursive: true });
		const pack = Bun.spawn(
			[
				process.execPath,
				"pm",
				"pack",
				"--quiet",
				"--ignore-scripts",
				"--destination",
				resolve(destination),
			],
			{ cwd: staging, stdout: "pipe", stderr: "pipe" },
		);
		const [exitCode, stdout, stderr] = await Promise.all([
			pack.exited,
			new Response(pack.stdout).text(),
			new Response(pack.stderr).text(),
		]);
		if (exitCode !== 0)
			throw new PackError(`bun pm pack exited with ${exitCode}: ${stderr}`);
		return {
			file: join(resolve(destination), basename(stdout.trim())),
			manifest: published,
		};
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/**
 * Checks that the registry offers every version of a published package that
 * the packed `tarball` depends on through an alias. Throws a {@link PackError}
 * naming the first version it lacks, or if the registry does not answer
 * within the timeout or answers with an error.
 */
export async function checkDependenciesPublished(
	tarball: string,
	registry: PackageRegistry,
): Promise<void> {
	const manifest = await packedManifestOf(tarball);
	for (const range of Object.values(manifest.dependencies ?? {})) {
		const [, dependency, version] = PUBLISHED_ALIAS.exec(range) ?? [];
		if (dependency === undefined || version === undefined) continue;
		const offered = await offeredVersionsOf(dependency, registry);
		if (!offered.has(version))
			throw new PackError(
				`${manifest.name} depends on ${dependency} ${version}, which ${registry.url} does not offer; publish it first`,
			);
	}
}

async function packedManifestOf(
	tarball: string,
): Promise<z.infer<typeof packedManifestSchema>> {
	const files = await new Bun.Archive(await Bun.file(tarball).bytes()).files();
	const packageJson = files.get("package/package.json");
	if (packageJson === undefined)
		throw new PackError(`${tarball} contains no package/package.json`);
	return packedManifestSchema.parse(JSON.parse(await packageJson.text()));
}

async function offeredVersionsOf(
	dependency: string,
	registry: PackageRegistry,
): Promise<ReadonlySet<string>> {
	const url = new URL(dependency.replace("/", "%2f"), registry.url);
	let response: Response;
	try {
		response = await fetch(url, {
			headers: {
				accept: "application/json",
				...(registry.token === undefined
					? {}
					: { authorization: `Bearer ${registry.token}` }),
			},
			signal: AbortSignal.timeout(registry.timeoutMs),
		});
	} catch (error) {
		if (error instanceof DOMException && error.name === "TimeoutError")
			throw new PackError(
				`${registry.url} did not answer within ${registry.timeoutMs} ms for ${dependency}`,
			);
		throw error;
	}
	if (response.status === 404) return new Set();
	if (!response.ok)
		throw new PackError(
			`${registry.url} answered ${response.status} for ${dependency}`,
		);
	return new Set(
		Object.keys(packumentSchema.parse(await response.json()).versions),
	);
}

async function stagePackage(
	name: PublishedPackageName,
	manifest: WorkspaceManifest,
	staging: string,
): Promise<PublishedManifest> {
	const source = join(PACKAGES_DIRECTORY, name);
	await cp(LICENSE_FILE, join(staging, "LICENSE"));
	for (const document of ["README.md", "templates"])
		if (await exists(join(source, document)))
			await cp(join(source, document), join(staging, document), {
				recursive: true,
			});
	const base = {
		name: publishedNameOf(manifest.name),
		version: manifest.version,
		license: "SEE LICENSE IN LICENSE",
		repository: {
			type: "git",
			url: REPOSITORY_URL,
			directory: `packages/${name}`,
		},
		publishConfig: { registry: PACKAGE_REGISTRY },
		type: "module",
	} as const;
	switch (CONTENTS[name]) {
		case "sources": {
			await copySources(source, staging);
			return {
				...base,
				...(manifest.exports === undefined
					? {}
					: { exports: manifest.exports }),
				dependencies: await publishedDependenciesOf(manifest, "reject"),
			};
		}
		case "bundled_cli": {
			const dependencies = await publishedDependenciesOf(manifest, "bundle");
			return {
				...base,
				bin: await bundleCli(manifest, source, staging, dependencies),
				dependencies,
			};
		}
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return false;
		throw error;
	}
}

async function copySources(source: string, staging: string): Promise<void> {
	for await (const path of new Bun.Glob("src/**/*").scan({
		cwd: source,
		onlyFiles: true,
	}))
		if (!TEST_FILE.test(path))
			await cp(join(source, path), join(staging, path));
}

async function publishedDependenciesOf(
	manifest: WorkspaceManifest,
	unpublishedWorkspacePackage: "reject" | "bundle",
): Promise<Readonly<Record<string, string>>> {
	const dependencies: Record<string, string> = {};
	for (const [dependency, range] of Object.entries(
		manifest.dependencies ?? {},
	)) {
		if (!range.startsWith(WORKSPACE_PROTOCOL)) {
			dependencies[dependency] = range;
			continue;
		}
		const workspaceName = workspaceDirectoryOf(dependency);
		if (workspaceName !== undefined && isPublished(workspaceName)) {
			const { version } = await workspaceManifestOf(workspaceName);
			dependencies[dependency] =
				`npm:${publishedNameOf(dependency)}@^${version}`;
			continue;
		}
		if (unpublishedWorkspacePackage === "reject")
			throw new PackError(
				`${manifest.name} depends on the unpublished workspace package ${dependency}`,
			);
	}
	return dependencies;
}

async function bundleCli(
	manifest: WorkspaceManifest,
	source: string,
	staging: string,
	dependencies: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>>> {
	const bundled = new Set(
		Object.entries(manifest.dependencies ?? {})
			.filter(
				([dependency, range]) =>
					range.startsWith(WORKSPACE_PROTOCOL) && !(dependency in dependencies),
			)
			.map(([dependency]) => dependency),
	);
	const imported = new Set<string>();
	const bin: Record<string, string> = {};
	for (const [command, entry] of Object.entries(manifest.bin ?? {})) {
		const build = await Bun.build({
			entrypoints: [join(source, entry)],
			outdir: join(staging, BUNDLE_DIRECTORY),
			target: "bun",
			format: "esm",
			naming: { entry: "[name].js" },
			throw: false,
			plugins: [
				{
					name: "external-packages",
					setup(builder) {
						builder.onResolve({ filter: /^[^./]/ }, ({ path }) => {
							const packageName = packageNameOf(path);
							if (bundled.has(packageName)) return undefined;
							imported.add(packageName);
							return { path, external: true };
						});
					},
				},
			],
		});
		if (!build.success)
			throw new PackError(
				`the CLI ${entry} of ${manifest.name} cannot be bundled: ${build.logs.map(String).join("; ")}`,
			);
		const file = join(staging, BUNDLE_DIRECTORY, `${parse(entry).name}.js`);
		await chmod(file, 0o755);
		bin[command] = `./${relative(staging, file)}`;
	}
	const undeclared = [...imported].filter(
		(packageName) =>
			!isBuiltin(packageName) &&
			!packageName.startsWith("bun:") &&
			!(packageName in dependencies),
	);
	if (undeclared.length > 0)
		throw new PackError(
			`the CLI of ${manifest.name} imports ${undeclared.join(", ")}, which its package.json does not name as dependencies`,
		);
	return bin;
}

function packageNameOf(specifier: string): string {
	const [first, second] = specifier.split("/");
	return specifier.startsWith("@")
		? `${first}/${second}`
		: (first ?? specifier);
}

/** The name `@workbench/<x>` is published under: `@cheety/workbench-<x>`. */
export function publishedNameOf(workspaceName: string): string {
	return `${PUBLISHED_SCOPE}/workbench-${workspaceName.slice(`${WORKSPACE_SCOPE}/`.length)}`;
}

function workspaceDirectoryOf(packageName: string): string | undefined {
	return packageName.startsWith(`${WORKSPACE_SCOPE}/`)
		? packageName.slice(`${WORKSPACE_SCOPE}/`.length)
		: undefined;
}

function isPublished(name: string): name is PublishedPackageName {
	return PUBLISHED_PACKAGES.some((published) => published === name);
}

/** The version in `packages/<directory>/package.json`. */
export async function workspaceVersionOf(directory: string): Promise<string> {
	return (await workspaceManifestOf(directory)).version;
}

async function workspaceManifestOf(
	directory: string,
): Promise<WorkspaceManifest> {
	return workspaceManifestSchema.parse(
		await Bun.file(join(PACKAGES_DIRECTORY, directory, "package.json")).json(),
	);
}
