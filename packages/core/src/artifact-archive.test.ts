import { describe, expect, test } from "bun:test";
import {
	checkArtifactEntry,
	InvalidArtifactError,
	MAX_ARTIFACT_ARCHIVE_BYTES,
	readArtifactArchive,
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
	test("returns every file by its path", () => {
		const archive = tarball([
			{ path: "artifact.json", content: '{"format":1}' },
			{ path: "server/plugin.js", content: "export default {};" },
		]);

		expect(contentsOf(readArtifactArchive(archive))).toEqual({
			"artifact.json": '{"format":1}',
			"server/plugin.js": "export default {};",
		});
	});

	test("takes a long path from a pax header and joins the ustar prefix", () => {
		const long = `client/${"a".repeat(120)}.js`;
		const archive = tarball([
			paxPath(long),
			{ path: "ignored", content: "long" },
			{ prefix: "migrations", path: "0001_tables.sql", content: "create" },
		]);

		expect(contentsOf(readArtifactArchive(archive))).toEqual({
			[long]: "long",
			"migrations/0001_tables.sql": "create",
		});
	});

	test("skips directories", () => {
		const archive = tarball([
			{ path: "server/", type: "5" },
			{ path: "server/plugin.js", content: "code" },
		]);

		expect([...readArtifactArchive(archive).keys()]).toEqual([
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
	] as const)("rejects an archive with %s as unsafe", (_, entries) => {
		expect(() => readArtifactArchive(tarball(entries))).toThrow(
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
	])("rejects an archive in which %s as invalid", (_, paths) => {
		const archive = tarball(paths.map((path) => ({ path, content: "x" })));

		expect(() => readArtifactArchive(archive)).toThrow(InvalidArtifactError);
	});

	test("rejects bytes that are not gzip as invalid", () => {
		expect(() => readArtifactArchive(tarArchive([]))).toThrow(
			InvalidArtifactError,
		);
	});

	test("names what the decompression reported as the cause of the rejection", () => {
		expect(() => readArtifactArchive(tarArchive([]))).toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				cause: expect.any(Error),
			}),
		);
	});

	test("rejects an archive that decompresses to more than the bound as invalid", () => {
		const bomb = gzippedZeros(MAX_ARTIFACT_ARCHIVE_BYTES + 1);

		expect(() => readArtifactArchive(bomb)).toThrow(
			expect.objectContaining({
				name: "InvalidArtifactError",
				message: expect.stringContaining("more than"),
				cause: expect.any(RangeError),
			}),
		);
	});

	test("rejects a header with a wrong checksum as invalid", () => {
		const archive = tarArchive([{ path: "artifact.json", content: "{}" }]);
		archive[0] = "b".charCodeAt(0);

		expect(() => readArtifactArchive(Bun.gzipSync(archive))).toThrow(
			InvalidArtifactError,
		);
	});

	test("rejects an archive that ends inside a file as invalid", () => {
		const archive = tarArchive([{ path: "artifact.json", content: "{}" }]);

		expect(() =>
			readArtifactArchive(Bun.gzipSync(archive.subarray(0, 512))),
		).toThrow(InvalidArtifactError);
	});

	test("rejects with the reason invalid_artifact", () => {
		expect(() => readArtifactArchive(new Uint8Array([1, 2, 3]))).toThrow(
			expect.objectContaining({ reason: "invalid_artifact" }),
		);
	});
});
