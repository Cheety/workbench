import { join } from "node:path";
import { z } from "zod";
import { reproducibleTarball } from "../tarball.ts";

const dependencyMapSchema = z.record(z.string(), z.string());

const lockedMetadataSchema = z.object({
	dependencies: dependencyMapSchema.optional(),
	optionalDependencies: dependencyMapSchema.optional(),
	peerDependencies: dependencyMapSchema.optional(),
	optionalPeers: z.array(z.string()).optional(),
	bin: dependencyMapSchema.optional(),
	os: z.union([z.string(), z.array(z.string())]).optional(),
	cpu: z.union([z.string(), z.array(z.string())]).optional(),
	libc: z.union([z.string(), z.array(z.string())]).optional(),
	bundled: z.literal(true).optional(),
});

const lockedPackageSchema = z.tuple([
	z.string(),
	z.literal(""),
	lockedMetadataSchema,
	z.string(),
]);

const lockfileSchema = z.object({
	packages: z.record(z.string(), z.array(z.unknown())),
});

const packageJsonSchema = z.looseObject({
	name: z.string(),
	version: z.string(),
});

type VersionMetadata = Readonly<Record<string, unknown>>;

type OfferedVersion = {
	readonly metadata: VersionMetadata;
	readonly tarball: () => Promise<Uint8Array | undefined>;
	readonly lockedIntegrity: string | undefined;
};

export type LocalRegistry = {
	readonly url: string;
	readonly stop: () => Promise<void>;
};

/**
 * An npm registry on 127.0.0.1 that offers the given package tarballs and every
 * third-party package the workspace lockfile names, so an install outside the
 * workspace resolves the same versions without touching the network. Packages
 * the workspace did not install, such as binaries for other platforms, are
 * offered as metadata only; fetching their tarball answers 404.
 */
export async function startLocalRegistry(options: {
	readonly workspaceRoot: string;
	readonly tarballs: readonly string[];
}): Promise<LocalRegistry> {
	const offered = new Map<string, Map<string, OfferedVersion>>();
	const offer = (name: string, version: string, entry: OfferedVersion) => {
		const versions = offered.get(name) ?? new Map<string, OfferedVersion>();
		versions.set(version, entry);
		offered.set(name, versions);
	};
	const installed = await installedPackagesOf(options.workspaceRoot);
	for (const locked of await lockedPackagesOf(options.workspaceRoot)) {
		const directory = installed.get(`${locked.name}@${locked.version}`);
		offer(locked.name, locked.version, {
			metadata: locked.metadata,
			tarball: async () =>
				directory === undefined ? undefined : packedDirectory(directory),
			lockedIntegrity: locked.integrity,
		});
	}
	for (const file of options.tarballs) {
		const bytes = await Bun.file(file).bytes();
		const packageJson = (await new Bun.Archive(bytes).files()).get(
			"package/package.json",
		);
		const manifest = packageJsonSchema.parse(
			JSON.parse((await packageJson?.text()) ?? "null"),
		);
		offer(manifest.name, manifest.version, {
			metadata: manifest,
			tarball: async () => bytes,
			lockedIntegrity: undefined,
		});
	}
	const tarballs = new Map<string, Uint8Array>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const path = decodeURIComponent(new URL(request.url).pathname.slice(1));
			const tarball = tarballs.get(path);
			if (tarball !== undefined) return new Response(tarball);
			const versions = offered.get(path);
			if (versions === undefined)
				return Response.json({ error: "not found" }, { status: 404 });
			const document: Record<string, unknown> = {};
			for (const [version, entry] of versions) {
				const key = `-/${path}/${version}.tgz`;
				const bytes = await entry.tarball();
				if (bytes !== undefined) tarballs.set(key, bytes);
				document[version] = {
					...entry.metadata,
					name: path,
					version,
					dist: {
						tarball: new URL(key, server.url).href,
						integrity:
							bytes === undefined
								? entry.lockedIntegrity
								: `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`,
					},
				};
			}
			return Response.json({
				name: path,
				"dist-tags": { latest: [...versions.keys()].at(-1) },
				versions: document,
			});
		},
	});
	return { url: server.url.href, stop: () => server.stop(true) };
}

type LockedPackage = {
	readonly name: string;
	readonly version: string;
	readonly metadata: VersionMetadata;
	readonly integrity: string;
};

async function lockedPackagesOf(
	workspaceRoot: string,
): Promise<readonly LockedPackage[]> {
	const { packages } = lockfileSchema.parse(
		Bun.JSONC.parse(await Bun.file(join(workspaceRoot, "bun.lock")).text()),
	);
	const entries = new Map<string, z.infer<typeof lockedPackageSchema>>();
	for (const [key, value] of Object.entries(packages)) {
		const parsed = lockedPackageSchema.safeParse(value);
		if (parsed.success) entries.set(key, parsed.data);
	}
	const bundledBy = new Map<string, string[]>();
	for (const [key, [identifier, , metadata]] of entries) {
		if (metadata.bundled !== true) continue;
		const { name } = nameAndVersionOf(identifier);
		const parent = key.slice(0, -(name.length + 1));
		bundledBy.set(parent, [...(bundledBy.get(parent) ?? []), name]);
	}
	const locked: LockedPackage[] = [];
	for (const [key, [identifier, , metadata, integrity]] of entries) {
		if (metadata.bundled === true) continue;
		const {
			optionalPeers,
			bundled: _bundled,
			dependencies,
			...rest
		} = metadata;
		const bundled = new Set(bundledBy.get(key));
		locked.push({
			...nameAndVersionOf(identifier),
			metadata: {
				...rest,
				dependencies: Object.fromEntries(
					Object.entries(dependencies ?? {}).filter(
						([dependency]) => !bundled.has(dependency),
					),
				),
				...(optionalPeers === undefined
					? {}
					: {
							peerDependenciesMeta: Object.fromEntries(
								optionalPeers.map((peer) => [peer, { optional: true }]),
							),
						}),
			},
			integrity,
		});
	}
	return locked;
}

function nameAndVersionOf(identifier: string): {
	readonly name: string;
	readonly version: string;
} {
	const separator = identifier.lastIndexOf("@");
	return {
		name: identifier.slice(0, separator),
		version: identifier.slice(separator + 1),
	};
}

async function installedPackagesOf(
	workspaceRoot: string,
): Promise<ReadonlyMap<string, string>> {
	const store = join(workspaceRoot, "node_modules", ".bun");
	const installed = new Map<string, string>();
	for (const pattern of [
		"*/node_modules/*/package.json",
		"*/node_modules/@*/*/package.json",
	])
		for await (const file of new Bun.Glob(pattern).scan({
			cwd: store,
			onlyFiles: true,
		})) {
			const directory = join(store, file, "..");
			const manifest = packageJsonSchema.safeParse(
				await Bun.file(join(store, file)).json(),
			);
			if (
				manifest.success &&
				file.endsWith(`/node_modules/${manifest.data.name}/package.json`)
			)
				installed.set(
					`${manifest.data.name}@${manifest.data.version}`,
					directory,
				);
		}
	return installed;
}

async function packedDirectory(directory: string): Promise<Uint8Array> {
	const files = new Map<string, Uint8Array>();
	for await (const path of new Bun.Glob("**/*").scan({
		cwd: directory,
		onlyFiles: true,
		dot: true,
	}))
		files.set(`package/${path}`, await Bun.file(join(directory, path)).bytes());
	return reproducibleTarball(files);
}
