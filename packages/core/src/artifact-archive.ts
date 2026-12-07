import { gunzipSync } from "node:zlib";

const BLOCK = 512;

/** The fields of a ustar header as [offset, end) byte ranges. */
const NAME = [0, 100] as const;

const SIZE = [124, 136] as const;

const CHECKSUM = [148, 156] as const;

const TYPE_FLAG_OFFSET = 156;

const PREFIX = [345, 500] as const;

/** An archive that decompresses to more bytes is refused, so a gzip bomb cannot exhaust the memory of the instance. */
export const MAX_ARTIFACT_ARCHIVE_BYTES = 128 * 1024 * 1024;

export type ArtifactEntryKind =
	| "file"
	| "directory"
	| "symlink"
	| "hardlink"
	| "other";

export type ArtifactEntry = {
	readonly path: string;
	readonly kind: ArtifactEntryKind;
};

/** The archive tries to write outside its own directory or to create a link; reason `unsafe_artifact`. */
export class UnsafeArtifactError extends Error {
	readonly reason = "unsafe_artifact";

	constructor(problem: string) {
		super(`the artifact is unsafe: ${problem}`);
		this.name = "UnsafeArtifactError";
	}
}

/** The bytes are no readable gzip-compressed tar archive; reason `invalid_artifact`. */
export class InvalidArtifactError extends Error {
	readonly reason = "invalid_artifact";

	constructor(problem: string) {
		super(`the artifact is invalid: ${problem}`);
		this.name = "InvalidArtifactError";
	}
}

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

/**
 * Accepts only regular files and directories whose path stays inside the
 * directory the artifact is extracted to; throws `UnsafeArtifactError` otherwise.
 */
export function checkArtifactEntry({ path, kind }: ArtifactEntry): void {
	const shown = JSON.stringify(path);
	if (kind !== "file" && kind !== "directory")
		throw new UnsafeArtifactError(`the entry ${shown} is a ${kind}`);
	if (path.includes("\0") || path.includes("\\"))
		throw new UnsafeArtifactError(
			`the path ${shown} contains NUL or a backslash`,
		);
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path))
		throw new UnsafeArtifactError(`the path ${shown} is absolute`);
	const relative =
		kind === "directory" && path.endsWith("/") ? path.slice(0, -1) : path;
	if (relative.split("/").some((segment) => UNSAFE_SEGMENTS.has(segment)))
		throw new UnsafeArtifactError(
			`the path ${shown} has an empty, . or .. segment`,
		);
}

const KINDS: Readonly<Record<string, ArtifactEntryKind>> = {
	"0": "file",
	"\0": "file",
	"5": "directory",
	"1": "hardlink",
	"2": "symlink",
};

const decoder = new TextDecoder();

/**
 * Reads a gzip-compressed ustar archive into its files by path. Throws
 * `UnsafeArtifactError` for an entry the path rule rejects or a path that
 * appears twice, `InvalidArtifactError` for anything that is no such archive
 * or a file that another file lies below.
 */
export function readArtifactArchive(
	bytes: Uint8Array<ArrayBuffer>,
): ReadonlyMap<string, Uint8Array> {
	const archive = gunzip(bytes);
	const files = new Map<string, Uint8Array>();
	let paxPath: string | undefined;
	for (let offset = 0; offset + BLOCK <= archive.length; ) {
		const header = archive.subarray(offset, offset + BLOCK);
		if (header.every((byte) => byte === 0)) {
			checkNoFileIsADirectory(files.keys());
			return files;
		}
		checkChecksum(header);
		const size = octal(header.subarray(...SIZE));
		const start = offset + BLOCK;
		if (start + size > archive.length)
			throw new InvalidArtifactError("the archive ends inside an entry");
		const content = archive.subarray(start, start + size);
		offset = start + Math.ceil(size / BLOCK) * BLOCK;
		const typeFlag = String.fromCharCode(header[TYPE_FLAG_OFFSET] ?? 0);
		if (typeFlag === "x") {
			paxPath = paxPathOf(content);
			continue;
		}
		const path = paxPath ?? ustarPath(header);
		paxPath = undefined;
		const kind = KINDS[typeFlag] ?? "other";
		checkArtifactEntry({ path, kind });
		if (kind === "directory") continue;
		if (files.has(path))
			throw new UnsafeArtifactError(
				`the path ${JSON.stringify(path)} appears twice`,
			);
		files.set(path, content.slice());
	}
	throw new InvalidArtifactError("the archive has no end marker");
}

/** Extracting a file below another file fails, so the archive is no extractable artifact. */
function checkNoFileIsADirectory(paths: Iterable<string>): void {
	const files = new Set(paths);
	for (const path of files) {
		const segments = path.split("/");
		for (let end = 1; end < segments.length; end++) {
			const directory = segments.slice(0, end).join("/");
			if (files.has(directory))
				throw new InvalidArtifactError(
					`the path ${JSON.stringify(directory)} is a file and the directory of ${JSON.stringify(path)}`,
				);
		}
	}
}

function gunzip(bytes: Uint8Array<ArrayBuffer>): Uint8Array {
	try {
		return gunzipSync(bytes, { maxOutputLength: MAX_ARTIFACT_ARCHIVE_BYTES });
	} catch (error) {
		if (error instanceof RangeError)
			throw new InvalidArtifactError(
				`the archive decompresses to more than ${MAX_ARTIFACT_ARCHIVE_BYTES} bytes`,
			);
		throw new InvalidArtifactError("the archive is not gzip-compressed");
	}
}

/** The checksum counts its own field as spaces. */
const SPACE = 0x20;

function checkChecksum(header: Uint8Array): void {
	const [checksumStart, checksumEnd] = CHECKSUM;
	const recorded = octal(header.subarray(checksumStart, checksumEnd));
	let sum = 0;
	for (const [index, byte] of header.entries())
		sum += index >= checksumStart && index < checksumEnd ? SPACE : byte;
	if (sum !== recorded)
		throw new InvalidArtifactError("an entry header has a wrong checksum");
}

function octal(field: Uint8Array): number {
	const digits = text(field).trim();
	if (!/^[0-7]+$/.test(digits))
		throw new InvalidArtifactError("an entry header has no octal number");
	return Number.parseInt(digits, 8);
}

function text(field: Uint8Array): string {
	const end = field.indexOf(0);
	return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

function ustarPath(header: Uint8Array): string {
	const name = text(header.subarray(...NAME));
	const prefix = text(header.subarray(...PREFIX));
	return prefix === "" ? name : `${prefix}/${name}`;
}

function paxPathOf(content: Uint8Array): string | undefined {
	let path: string | undefined;
	for (const record of decoder.decode(content).split("\n")) {
		const match = /^\d+ path=(.*)$/s.exec(record);
		if (match !== null) path = match[1];
	}
	return path;
}
