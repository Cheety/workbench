import { describe, expect, test } from "bun:test";
import {
	checkArtifactEntry,
	InvalidArtifactError,
	MAX_ARTIFACT_ARCHIVE_BYTES,
	readArtifactArchive,
	scanArtifactArchive,
	UnsafeArtifactError,
} from "./artifact-archive.ts";
import {
	gzippedZeros,
	paxPath,
	tarArchive,
	tarball,
} from "./testing/tarballs.ts";

const text = new TextDecoder();

function contentsOf(files: ReadonlyMap<string, Uint8Array>) {
	return Object.fromEntries(
		[...files].map(([path, bytes]) => [path, text.decode(bytes)]),
	);
}

describe("the path rule for an entry of an artifact", () => {
	test.each([
		["server/plugin.js"],
		["artifact.json"],
		["client/chunk-a1b2.js"],
		["migrations/0001_tables.sql"],
	])("accepts the file %s", (path) => {
		expect(() => checkArtifactEntry({ path, kind: "file" })).not.toThrow();
	});

	test("accepts a directory with a trailing slash", () => {
		expect(() =>
			checkArtifactEntry({ path: "server/", kind: "directory" }),
		).not.toThrow();
	});

	test.each([
		["../evil.js", "climbs out with .."],
		["server/../../evil.js", "climbs out with .. in the middle"],
		["server/..", "ends in .."],
		["/etc/passwd", "is absolute"],
		["C:/evil.js", "names a drive"],
		["server\\..\\evil.js", "uses backslashes"],
		["server//plugin.js", "has an empty segment"],
		["./server/plugin.js", "has a . segment"],
		["", "is empty"],
		["server/plugin\0.js", "contains NUL"],
	])("rejects the path %s, which %s", (path) => {
		expect(() => checkArtifactEntry({ path, kind: "file" })).toThrow(
			UnsafeArtifactError,
		);
	});

	test.each([["symlink"], ["hardlink"], ["other"]] as const)(
		"rejects an entry of the kind %s, whatever its path",
		(kind) => {
			expect(() =>
				checkArtifactEntry({ path: "server/plugin.js", kind }),
			).toThrow(UnsafeArtifactError);
		},
	);

	test("rejects with the reason unsafe_artifact", () => {
		expect(() =>
			checkArtifactEntry({ path: "../evil.js", kind: "file" }),
		).toThrow(
			expect.objectContaining({
				name: "UnsafeArtifactError",
				reason: "unsafe_artifact",
			}),
		);
	});
});

describe("reading an artifact archive", () => {
	test("returns every file by its path", async () => {
		const archive = tarball([
			{ path: "artifact.json", content: '{"format":1}' },
			{ path: "server/plugin.js", content: "export default {};" },
		]);

		expect(contentsOf(await readArtifactArchive(archive))).toEqual({
			"artifact.json": '{"format":1}',
			"server/plugin.js": "export default {};",
		});
	});

	test("takes a long path from a pax header and joins the ustar prefix", async () => {
		const long = `client/${"a".repeat(120)}.js`;
		const archive = tarball([
			paxPath(long),
			{ path: "ignored", content: "long" },
			{ prefix: "migrations", path: "0001_tables.sql", content: "create" },
		]);

		expect(contentsOf(await readArtifactArchive(archive))).toEqual({
			[long]: "long",
			"migrations/0001_tables.sql": "create",
		});
	});

	test("skips directories", async () => {
		const archive = tarball([
			{ path: "server/", type: "5" },
			{ path: "server/plugin.js", content: "code" },
		]);

		expect([...(await readArtifactArchive(archive)).keys()]).toEqual([
			"server/plugin.js",
		]);
	});

	test.each([
		["a path that climbs out", [{ path: "../../home/evil.js", content: "x" }]],
		[
			"a pax path that climbs out",
			[paxPath("../evil.js"), { path: "harmless.js", content: "x" }],
		],
		[
			"a symbolic link",
			[{ path: "server/plugin.js", type: "2", linkTarget: "/etc/passwd" }],
		],
		[
			"a hard link",
			[{ path: "server/plugin.js", type: "1", linkTarget: "artifact.json" }],
		],
		["a device", [{ path: "server/plugin.js", type: "3" }]],
		[
			"the same path twice",
			[
				{ path: "server/plugin.js", content: "first" },
				{ path: "server/plugin.js", content: "second" },
			],
		],
	] as const)("rejects an archive with %s as unsafe", async (_, entries) => {
		await expect(readArtifactArchive(tarball(entries))).rejects.toThrow(
			UnsafeArtifactError,
		);
	});

	test.each([
		[
			"a file is the directory of the file after it",
			["server", "server/plugin.js"],
		],
		[
			"a file is the directory of the file before it",
			["server/plugin.js", "server"],
		],
		[
			"a file is a directory further up",
			["client/chunks", "client/chunks/a/b.js"],
		],
	])("rejects an archive in which %s as invalid", async (_, paths) => {
		const archive = tarball(paths.map((path) => ({ path, content: "x" })));

		await expect(readArtifactArchive(archive)).rejects.toThrow(
			InvalidArtifactError,
		);
	});

	test("rejects bytes that are not gzip as invalid", async () => {
		await expect(readArtifactArchive(tarArchive([]))).rejects.toThrow(
			InvalidArtifactError,
		);
	});

	test("names what the decompression reported as the cause of the rejection", async () => {
		await expect(readArtifactArchive(tarArchive([]))).rejects.toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				cause: expect.any(Error),
			}),
		);
	});

	test("rejects an archive that decompresses to more than the bound as too large", async () => {
		const bomb = gzippedZeros(MAX_ARTIFACT_ARCHIVE_BYTES + 1);

		await expect(readArtifactArchive(bomb)).rejects.toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				kind: "too_large",
				reason: "invalid_artifact",
				message: expect.stringContaining("more than"),
			}),
		);
	});

	test("yields to the event loop while decompressing a large archive", async () => {
		const large = tarball([
			{ path: "client/bundle.js", content: new Uint8Array(16 * 1024 * 1024) },
		]);
		let turns = 0;
		let done = false;
		const tick = () => {
			if (done) return;
			turns += 1;
			setImmediate(tick);
		};
		setImmediate(tick);
		try {
			await readArtifactArchive(large);
		} finally {
			done = true;
		}

		expect(turns).toBeGreaterThan(1);
	});

	test("rejects a header with a wrong checksum as invalid", async () => {
		const archive = tarArchive([{ path: "artifact.json", content: "{}" }]);
		archive[0] = "b".charCodeAt(0);

		await expect(readArtifactArchive(Bun.gzipSync(archive))).rejects.toThrow(
			InvalidArtifactError,
		);
	});

	test("rejects an archive that ends inside a file as invalid", async () => {
		const archive = tarArchive([{ path: "artifact.json", content: "{}" }]);

		await expect(
			readArtifactArchive(Bun.gzipSync(archive.subarray(0, 512))),
		).rejects.toThrow(InvalidArtifactError);
	});

	test("rejects with the reason invalid_artifact", async () => {
		await expect(
			readArtifactArchive(new Uint8Array([1, 2, 3])),
		).rejects.toThrow(expect.objectContaining({ reason: "invalid_artifact" }));
	});
});

describe("scanning an artifact archive", () => {
	test("delivers only selected files to their consumers while returning every file path", async () => {
		const archive = tarball([
			{ path: "artifact.json", content: '{"format":1}' },
			{ path: "client/bundle.js", content: "console.log('ignored');" },
			{ path: "server/plugin.js", content: "export default {};" },
		]);
		const buffered = new Map<string, string>();
		const offeredSizes: Record<string, number> = {};

		const paths = await scanArtifactArchive(archive, ({ path, size }) => {
			offeredSizes[path] = size;
			return path === "artifact.json"
				? (content) => buffered.set(path, text.decode(content))
				: null;
		});

		expect([...paths]).toEqual([
			"artifact.json",
			"client/bundle.js",
			"server/plugin.js",
		]);
		expect(offeredSizes).toEqual({
			"artifact.json": 12,
			"client/bundle.js": 23,
			"server/plugin.js": 18,
		});
		expect(Object.fromEntries(buffered)).toEqual({
			"artifact.json": '{"format":1}',
		});
	});

	test("still rejects unsafe, duplicate, or conflicting skipped entries without offering unsafe or duplicate entries", async () => {
		const unsafe = tarball([{ path: "../evil.js", content: "1" }]);
		const duplicate = tarball([
			{ path: "client/a.js", content: "1" },
			{ path: "client/a.js", content: "2" },
		]);
		const fileAsDir = tarball([
			{ path: "client/a", content: "1" },
			{ path: "client/a/b.js", content: "2" },
		]);
		const offered: string[] = [];

		await expect(
			scanArtifactArchive(unsafe, ({ path }) => {
				offered.push(path);
				return null;
			}),
		).rejects.toThrow(UnsafeArtifactError);
		await expect(
			scanArtifactArchive(duplicate, ({ path }) => {
				offered.push(path);
				return null;
			}),
		).rejects.toThrow(UnsafeArtifactError);
		await expect(scanArtifactArchive(fileAsDir, () => null)).rejects.toThrow(
			InvalidArtifactError,
		);
		expect(offered).toEqual(["client/a.js"]);
	});

	test("rejects an archive whose tar header claims more bytes than remain without allocating that size", async () => {
		const archive = tarArchive([{ path: "artifact.json", content: "short" }]);
		const encoder = new TextEncoder();
		archive.set(encoder.encode("77777777777\0"), 124);
		archive.set(encoder.encode("        "), 148);
		const checksum = archive
			.subarray(0, 512)
			.reduce((sum, byte) => sum + byte, 0);
		archive.set(
			encoder.encode(`${checksum.toString(8).padStart(6, "0")}\0 `),
			148,
		);

		await expect(
			scanArtifactArchive(Bun.gzipSync(archive), () => () => {}),
		).rejects.toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				message: expect.stringContaining("ends inside an entry"),
			}),
		);
	});

	test("rejects an archive that hides a gzip bomb after the tar end marker", async () => {
		const valid = tarball([{ path: "artifact.json", content: "{}" }]);
		const trailingBomb = gzippedZeros(MAX_ARTIFACT_ARCHIVE_BYTES + 1);
		const combined = new Uint8Array(valid.byteLength + trailingBomb.byteLength);
		combined.set(valid, 0);
		combined.set(trailingBomb, valid.byteLength);

		await expect(scanArtifactArchive(combined, () => null)).rejects.toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				kind: "too_large",
			}),
		);
	});
});
