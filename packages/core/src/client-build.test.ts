import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ShellRelease } from "./client/shell-release.ts";
import { buildClient } from "./client-build.ts";

const BUILD_TIMEOUT_MS = 60_000;

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

const SHARED_MODULES = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"@workbench/ui",
	"@workbench/sdk/client",
];

const importMapSchema = z.object({ imports: z.record(z.string(), z.string()) });

function importMapOf(page: string): Readonly<Record<string, string>> {
	const [, json = ""] =
		/<script type="importmap">(.*?)<\/script>/s.exec(page) ?? [];
	return importMapSchema.parse(JSON.parse(json)).imports;
}

async function fileText(directory: string, path: string): Promise<string> {
	return Bun.file(join(directory, path)).text();
}

let outputDirectory = "";
let release: ShellRelease;

beforeAll(async () => {
	outputDirectory = await temporaryDirectory("workbench-client-");
	const build = await buildClient({ outputDirectory });
	if (!build.built)
		throw new Error(`the client did not build: ${build.problems.join("; ")}`);
	release = build.release;
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
	for (const directory of temporaryDirectories)
		await rm(directory, { recursive: true, force: true });
});

describe("the client build", () => {
	test("lists the script, stylesheet, theme hint and icons of the page as files of the shell", async () => {
		const page = await fileText(outputDirectory, "index.html");
		const referenced = [...page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
			.map(([, path]) => path)
			.concat(
				[
					...(await fileText(outputDirectory, "manifest.webmanifest")).matchAll(
						/"src":"(\/assets\/[^"]+)"/g,
					),
				].map(([, path]) => path),
			);

		expect(referenced).toHaveLength(5);
		expect(release.files).toEqual(expect.arrayContaining(referenced));
	});

	test("maps each module it shares with plugin chunks to a file of the shell in an import map", async () => {
		const imports = importMapOf(await fileText(outputDirectory, "index.html"));

		expect(Object.keys(imports).sort()).toEqual([...SHARED_MODULES].sort());
		expect(release.files).toEqual(
			expect.arrayContaining(Object.values(imports)),
		);
	});

	test("shares react with the named exports a plugin chunk imports from it", async () => {
		const imports = importMapOf(await fileText(outputDirectory, "index.html"));

		const react: unknown = await import(
			join(outputDirectory, imports.react ?? "")
		);

		expect(react).toMatchObject({
			useState: expect.any(Function),
			createElement: expect.any(Function),
			default: expect.objectContaining({ useState: expect.any(Function) }),
		});
	});

	test("lists every file it writes under /assets/ as a file of the shell", async () => {
		const assets = (await readdir(join(outputDirectory, "assets"))).map(
			(asset) => `/assets/${asset}`,
		);

		expect([...release.files].sort()).toEqual(
			["/manifest.webmanifest", ...assets].sort(),
		);
	});

	test("writes the page, manifest, service worker and assets of the shell, and no catalog of a plugin", async () => {
		const written = await readdir(outputDirectory);

		expect(written.sort()).toEqual([
			"assets",
			"index.html",
			"manifest.webmanifest",
			"service-worker.js",
		]);
	});
});
