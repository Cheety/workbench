import { afterAll, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildBuiltInSource } from "./built-in-source-build.ts";
import { stagingDirectoryOf } from "./built-in-sources.ts";
import type { BuiltInSourcesConfig } from "./config.ts";
import type { LoadedPlugins } from "./plugin-artifacts.ts";
import { thisInstanceProcess } from "./plugin-cache.ts";
import { loadEveryOfferedPlugin } from "./testing/offered-plugins.ts";

const REPOSITORY = join(import.meta.dir, "..", "..", "..");

const temporaryDirectories: string[] = [];

afterAll(async () => {
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

async function monorepoWith(pluginIds: readonly string[]): Promise<string> {
	const repository = await temporaryDirectory("workbench-repository-");
	await writeFile(
		join(repository, "package.json"),
		JSON.stringify({ name: "plugins", workspaces: ["packages/*"] }),
	);
	const sdk = join(repository, "node_modules", "@workbench", "sdk");
	await mkdir(join(sdk, ".."), { recursive: true });
	await symlink(await realpath(join(REPOSITORY, "packages", "sdk")), sdk);
	for (const pluginId of pluginIds) {
		const directory = join(
			repository,
			"packages",
			`plugin-${pluginId.replace("/", "--")}`,
		);
		await mkdir(join(directory, "src"), { recursive: true });
		await writeFile(
			join(directory, "package.json"),
			JSON.stringify({
				name: `@${pluginId.replace("/", "/plugin-")}`,
				version: "1.0.0",
				type: "module",
				workbench: { plugin: { name: pluginId, entry: "./src/plugin.ts" } },
			}),
		);
		await writeFile(
			join(directory, "src", "plugin.ts"),
			`import { definePlugin } from "@workbench/sdk";\nexport default definePlugin({ manifest: { name: ${JSON.stringify(pluginId)} } });\n`,
		);
	}
	return repository;
}

async function loadedPlugins(
	config: BuiltInSourcesConfig,
): Promise<LoadedPlugins> {
	return loadEveryOfferedPlugin(config);
}

describe("building the built-in source", () => {
	test("offers the plugins of the repository as artifacts the instance loads", async () => {
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		const cacheDirectory = await temporaryDirectory("workbench-cache-");

		expect(
			await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory }),
		).toEqual({ built: true });

		const builtIn = await loadedPlugins({
			sourcesDirectory,
			cacheDirectory,
		});
		expect(builtIn.discovery.rejected).toEqual([]);
		expect(builtIn.discovery.unreadable).toEqual([]);
		expect(
			builtIn.discovery.packages.map(({ pluginId }) => pluginId).toSorted(),
		).toEqual([
			"workbench/default-layout",
			"workbench/reference",
			"workbench/tasks",
		]);
		expect(builtIn.clients.get("workbench/reference")?.chunk).toStartWith(
			"/plugins/",
		);
	});

	test("offers the plugins of each publisher in a source of its own", async () => {
		const repository = await monorepoWith(["acme/tasks", "globex/chores"]);
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		const cacheDirectory = await temporaryDirectory("workbench-cache-");

		expect(await buildBuiltInSource({ repository, sourcesDirectory })).toEqual({
			built: true,
		});

		const builtIn = await loadedPlugins({
			sourcesDirectory,
			cacheDirectory,
		});
		expect((await readdir(sourcesDirectory)).toSorted()).toEqual([
			"acme",
			"globex",
		]);
		expect(
			builtIn.discovery.packages.map(({ pluginId }) => pluginId).toSorted(),
		).toEqual(["acme/tasks", "globex/chores"]);
	});

	test("drops the source of a publisher whose plugins are gone", async () => {
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		expect(
			await buildBuiltInSource({
				repository: await monorepoWith(["acme/tasks", "globex/chores"]),
				sourcesDirectory,
			}),
		).toEqual({ built: true });

		expect(
			await buildBuiltInSource({
				repository: await monorepoWith(["acme/tasks"]),
				sourcesDirectory,
			}),
		).toEqual({ built: true });

		expect(await readdir(sourcesDirectory)).toEqual(["acme"]);
	});

	test("removes the staging directories crashed builds left, also of a publisher whose plugins are gone", async () => {
		const repository = await monorepoWith(["acme/tasks"]);
		const cleanSourcesDirectory =
			await temporaryDirectory("workbench-sources-");
		expect(
			await buildBuiltInSource({
				repository,
				sourcesDirectory: cleanSourcesDirectory,
			}),
		).toEqual({ built: true });
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		for (const publisher of ["acme", "globex"]) {
			await mkdir(join(sourcesDirectory, `.${publisher}.staging`));
			await writeFile(
				join(sourcesDirectory, `.${publisher}.staging`, "chores-0.9.0.tar.gz"),
				"partial",
			);
		}

		expect(await buildBuiltInSource({ repository, sourcesDirectory })).toEqual({
			built: true,
		});

		expect(await readdir(sourcesDirectory)).toEqual(["acme"]);
		expect((await readdir(join(sourcesDirectory, "acme"))).toSorted()).toEqual(
			(await readdir(join(cleanSourcesDirectory, "acme"))).toSorted(),
		);
	});

	test("keeps the staging directory of a build whose process still runs", async () => {
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		const running = stagingDirectoryOf(sourcesDirectory, "globex", {
			...(await thisInstanceProcess()),
			pid: process.ppid,
		});
		await mkdir(running);

		expect(
			await buildBuiltInSource({
				repository: await monorepoWith(["acme/tasks"]),
				sourcesDirectory,
			}),
		).toEqual({ built: true });

		expect((await readdir(sourcesDirectory)).toSorted()).toEqual(
			[basename(running), "acme"].toSorted(),
		);
	});

	test("keeps the last built source of each publisher when a rebuild fails", async () => {
		const repository = await monorepoWith(["acme/tasks", "globex/chores"]);
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		expect(await buildBuiltInSource({ repository, sourcesDirectory })).toEqual({
			built: true,
		});
		const built = {
			acme: (await readdir(join(sourcesDirectory, "acme"))).toSorted(),
			globex: (await readdir(join(sourcesDirectory, "globex"))).toSorted(),
		};
		await writeFile(
			join(repository, "packages", "plugin-acme--tasks", "package.json"),
			'{ "name": "@acme/plugin-tasks", ',
		);

		const rebuild = await buildBuiltInSource({ repository, sourcesDirectory });

		expect(rebuild.built).toBe(false);
		expect((await readdir(sourcesDirectory)).toSorted()).toEqual([
			"acme",
			"globex",
		]);
		expect((await readdir(join(sourcesDirectory, "acme"))).toSorted()).toEqual(
			built.acme,
		);
		expect(
			(await readdir(join(sourcesDirectory, "globex"))).toSorted(),
		).toEqual(built.globex);
	});

	test("keeps the last built source of a publisher whose only package declares a path outside the package", async () => {
		const repository = await monorepoWith(["acme/tasks", "globex/chores"]);
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		expect(await buildBuiltInSource({ repository, sourcesDirectory })).toEqual({
			built: true,
		});
		const built = (await readdir(join(sourcesDirectory, "globex"))).toSorted();
		await writeFile(
			join(repository, "packages", "plugin-globex--chores", "package.json"),
			JSON.stringify({
				name: "@globex/plugin-chores",
				version: "1.0.0",
				type: "module",
				workbench: { plugin: { name: "globex/chores", entry: "../x.ts" } },
			}),
		);

		const rebuild = await buildBuiltInSource({ repository, sourcesDirectory });

		expect(rebuild).toEqual({
			built: false,
			problems: [expect.stringContaining('"entry" must be a relative path')],
		});
		expect((await readdir(sourcesDirectory)).toSorted()).toEqual([
			"acme",
			"globex",
		]);
		expect(
			(await readdir(join(sourcesDirectory, "globex"))).toSorted(),
		).toEqual(built);
	});

	test("replaces the artifacts of an earlier build", async () => {
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");
		expect(
			await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory }),
		).toEqual({ built: true });
		const stale = join(sourcesDirectory, "workbench", "stale-0.1.0.tar.gz");
		await writeFile(stale, "stale");

		expect(
			await buildBuiltInSource({ repository: REPOSITORY, sourcesDirectory }),
		).toEqual({ built: true });

		expect(await Bun.file(stale).exists()).toBe(false);
	});

	test("fails with the problems of the build when the repository has no plugin package", async () => {
		const repository = await temporaryDirectory("workbench-repository-");
		await writeFile(
			join(repository, "package.json"),
			JSON.stringify({ name: "empty", workspaces: ["packages/*"] }),
		);
		const sourcesDirectory = await temporaryDirectory("workbench-sources-");

		const build = await buildBuiltInSource({ repository, sourcesDirectory });

		expect(build).toEqual({
			built: false,
			problems: [expect.stringContaining("no plugin package found")],
		});
	});
});
