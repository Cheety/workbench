import { describe, expect, test } from "bun:test";
import { reproducibleTarball } from "./tarball.ts";

async function unpacked(
	tarball: Uint8Array,
): Promise<Readonly<Record<string, string>>> {
	const files: Record<string, string> = {};
	for (const [path, file] of await new Bun.Archive(tarball).files())
		files[path] = await file.text();
	return files;
}

describe("a reproducible tarball", () => {
	test("holds every file with its path and content", async () => {
		const longPath = `migrations/${"0001_".padEnd(120, "a")}.sql`;
		const files = {
			"artifact.json": "{}\n",
			"client/index-1a2b.js": "export default 1;\n".repeat(40),
			[longPath]: "create table notes (id text primary key);\n",
		};

		const tarball = reproducibleTarball(
			new Map(
				Object.entries(files).map(([path, content]) => [
					path,
					new TextEncoder().encode(content),
				]),
			),
		);

		expect(await unpacked(tarball)).toEqual(files);
	});
});
