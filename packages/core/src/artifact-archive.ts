import { createGunzip } from "node:zlib";
import type { LoadFailureReason } from "./load-failures.ts";

const BLOCK = 512;

const GUNZIP_CHUNK_BYTES = 512 * 1024;

const NAME = [0, 100] as const;

const SIZE = [124, 136] as const;

const CHECKSUM = [148, 156] as const;

const TYPE_FLAG_OFFSET = 156;

const PREFIX = [345, 500] as const;

export const MAX_ARTIFACT_ARCHIVE_BYTES = 128 * 1024 * 1024;

type ArtifactEntryKind =
	| "file"
	| "directory"
	| "symlink"
	| "hardlink"
	| "other";

export type ArtifactEntry = {
	readonly path: string;
	readonly kind: ArtifactEntryKind;
};

export type InvalidArtifactProblem =
	| "malformed"
	| "too_large"
	| "name_mismatch"
	| "version_mismatch"
	| "catalog_invalid";

/**
 * Why the instance refuses an artifact. `message` is the sentence an operator
 * reads in a load failure or an API answer.
 */
export type ArtifactRejection =
	| {
			readonly kind: "invalid";
			readonly problem: InvalidArtifactProblem;
			readonly message: string;
	  }
	| { readonly kind: "unsafe"; readonly message: string };

export const ARTIFACT_REJECTION_REASONS = {
	invalid: "invalid_artifact",
	unsafe: "unsafe_artifact",
} as const satisfies Record<ArtifactRejection["kind"], LoadFailureReason>;

function invalidArtifactMessage(problem: string): string {
	return `the artifact is invalid: ${problem}`;
}

function unsafeArtifactMessage(problem: string): string {
	return `the artifact is unsafe: ${problem}`;
}

export function invalidArtifact(
	kind: InvalidArtifactProblem,
	problem: string,
): ArtifactRejection {
	return {
		kind: "invalid",
		problem: kind,
		message: invalidArtifactMessage(problem),
	};
}

export function unsafeArtifact(problem: string): ArtifactRejection {
	return { kind: "unsafe", message: unsafeArtifactMessage(problem) };
}

export class UnsafeArtifactError extends Error {
	readonly reason = ARTIFACT_REJECTION_REASONS.unsafe;

	constructor(problem: string) {
		super(unsafeArtifactMessage(problem));
		this.name = "UnsafeArtifactError";
	}
}

export class InvalidArtifactError extends Error {
	readonly reason = ARTIFACT_REJECTION_REASONS.invalid;

	constructor(
		problem: string,
		readonly kind: InvalidArtifactProblem,
	) {
		super(invalidArtifactMessage(problem));
		this.name = "InvalidArtifactError";
	}

	/** The error for a malformed artifact that `cause` gave away. */
	static causedBy(problem: string, cause: unknown): InvalidArtifactError {
		const error = new InvalidArtifactError(problem, "malformed");
		Object.defineProperty(error, "cause", { value: cause });
		return error;
	}
}

/**
 * The rejection that reading an archive threw. The reader aborts its stream by
 * throwing; every error other than a rejection is thrown on unchanged.
 */
export function rejectionOfThrown(error: unknown): ArtifactRejection {
	if (error instanceof InvalidArtifactError)
		return { kind: "invalid", problem: error.kind, message: error.message };
	if (error instanceof UnsafeArtifactError)
		return { kind: "unsafe", message: error.message };
	throw error;
}

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

/** What makes the entry unsafe to unpack, or `null` if nothing does. */
export function artifactEntryProblem({
	path,
	kind,
}: ArtifactEntry): string | null {
	const shown = JSON.stringify(path);
	if (kind !== "file" && kind !== "directory")
		return `the entry ${shown} is a ${kind}`;
	if (path.includes("\0") || path.includes("\\"))
		return `the path ${shown} contains NUL or a backslash`;
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path))
		return `the path ${shown} is absolute`;
	const relative =
		kind === "directory" && path.endsWith("/") ? path.slice(0, -1) : path;
	if (relative.split("/").some((segment) => UNSAFE_SEGMENTS.has(segment)))
		return `the path ${shown} has an empty, . or .. segment`;
	return null;
}

export function checkArtifactEntry(entry: ArtifactEntry): void {
	const problem = artifactEntryProblem(entry);
	if (problem !== null) throw new UnsafeArtifactError(problem);
}

const KINDS: Readonly<Record<string, ArtifactEntryKind>> = {
	"0": "file",
	"\0": "file",
	"5": "directory",
	"1": "hardlink",
	"2": "symlink",
};

const decoder = new TextDecoder();

type ArchiveEntry = {
	readonly path: string;
	readonly size: number;
};

type ArchiveFileConsumer = (content: Uint8Array) => void;

export type ArchiveEntrySelector = (
	entry: ArchiveEntry,
) => ArchiveFileConsumer | null;

export async function readArtifactArchive(
	bytes: Uint8Array,
): Promise<ReadonlyMap<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	await scanArtifactArchive(bytes, ({ path }) => (content) => {
		files.set(path, content);
	});
	return files;
}

export async function scanArtifactArchive(
	bytes: Uint8Array,
	onFile: ArchiveEntrySelector,
): Promise<ReadonlySet<string>> {
	const scanner = createTarScanner(onFile);
	await decompressGzip(bytes, scanner.feed);
	return scanner.finish();
}

type TarState =
	| { readonly phase: "header"; readonly filled: number }
	| {
			readonly phase: "content";
			readonly remaining: number;
			readonly padding: number;
			readonly chunks: Uint8Array[] | null;
			readonly finish: (collected: readonly Uint8Array[]) => void;
	  }
	| { readonly phase: "padding"; readonly remaining: number }
	| { readonly phase: "ended" };

function joinChunks(chunks: readonly Uint8Array[], length: number): Uint8Array {
	if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0];
	const joined = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}

function createTarScanner(onFile: ArchiveEntrySelector) {
	const files = new Set<string>();
	const header = new Uint8Array(BLOCK);
	let paxPath: string | undefined;
	let state: TarState = { phase: "header", filled: 0 };

	const beginContent = (
		size: number,
		padding: number,
		chunks: Uint8Array[] | null,
		finish: (collected: readonly Uint8Array[]) => void,
	): TarState => {
		if (size === 0) {
			finish([]);
			return { phase: "header", filled: 0 };
		}
		return { phase: "content", remaining: size, padding, chunks, finish };
	};

	const startEntry = (): TarState => {
		if (header.every((byte) => byte === 0)) return { phase: "ended" };
		checkChecksum(header);
		const size = octal(header.subarray(...SIZE));
		const padding = (BLOCK - (size % BLOCK)) % BLOCK;
		const typeFlag = String.fromCharCode(header[TYPE_FLAG_OFFSET] ?? 0);
		if (typeFlag === "x") {
			return beginContent(size, padding, [], (chunks) => {
				paxPath = paxPathOf(joinChunks(chunks, size));
			});
		}
		const path = paxPath ?? ustarPath(header);
		paxPath = undefined;
		const kind = KINDS[typeFlag] ?? "other";
		const isSelectable =
			kind === "file" &&
			!files.has(path) &&
			artifactEntryProblem({ path, kind }) === null;
		const consumer = isSelectable ? onFile({ path, size }) : null;
		return beginContent(
			size,
			padding,
			consumer === null ? null : [],
			(chunks) => {
				checkArtifactEntry({ path, kind });
				if (kind === "directory") return;
				if (files.has(path))
					throw new UnsafeArtifactError(
						`the path ${JSON.stringify(path)} appears twice`,
					);
				files.add(path);
				if (consumer !== null) consumer(joinChunks(chunks, size));
			},
		);
	};

	const advance = (chunk: Uint8Array, cursor: number): number => {
		switch (state.phase) {
			case "ended":
				return chunk.byteLength;
			case "header": {
				const take = Math.min(BLOCK - state.filled, chunk.byteLength - cursor);
				header.set(chunk.subarray(cursor, cursor + take), state.filled);
				const filled = state.filled + take;
				state = filled < BLOCK ? { phase: "header", filled } : startEntry();
				return cursor + take;
			}
			case "content": {
				const take = Math.min(state.remaining, chunk.byteLength - cursor);
				if (state.chunks !== null)
					state.chunks.push(chunk.slice(cursor, cursor + take));
				const remaining = state.remaining - take;
				if (remaining > 0) {
					state = { ...state, remaining };
					return cursor + take;
				}
				state.finish(state.chunks ?? []);
				state =
					state.padding > 0
						? { phase: "padding", remaining: state.padding }
						: { phase: "header", filled: 0 };
				return cursor + take;
			}
			case "padding": {
				const take = Math.min(state.remaining, chunk.byteLength - cursor);
				const remaining = state.remaining - take;
				state =
					remaining > 0
						? { phase: "padding", remaining }
						: { phase: "header", filled: 0 };
				return cursor + take;
			}
		}
	};

	const feed = (chunk: Uint8Array): void => {
		let cursor = 0;
		while (cursor < chunk.byteLength) cursor = advance(chunk, cursor);
	};

	const finish = (): ReadonlySet<string> => {
		if (state.phase === "content")
			throw new InvalidArtifactError(
				"the archive ends inside an entry",
				"malformed",
			);
		if (state.phase !== "ended")
			throw new InvalidArtifactError(
				"the archive has no end marker",
				"malformed",
			);
		checkNoFileIsADirectory(files);
		return files;
	};

	return { feed, finish };
}

function checkNoFileIsADirectory(paths: Iterable<string>): void {
	const files = new Set(paths);
	for (const path of files) {
		const segments = path.split("/");
		for (let end = 1; end < segments.length; end++) {
			const directory = segments.slice(0, end).join("/");
			if (files.has(directory))
				throw new InvalidArtifactError(
					`the path ${JSON.stringify(directory)} is a file and the directory of ${JSON.stringify(path)}`,
					"malformed",
				);
		}
	}
}

function decompressGzip(
	bytes: Uint8Array,
	onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
	const gunzip = createGunzip({ chunkSize: GUNZIP_CHUNK_BYTES });
	let decompressed = 0;
	let offset = 0;
	let settled = false;
	const { promise, resolve, reject } = Promise.withResolvers<void>();

	const fail = (error: unknown) => {
		if (settled) return;
		settled = true;
		gunzip.destroy();
		reject(error);
	};

	const pump = () => {
		while (offset < bytes.byteLength && !settled) {
			const slice = bytes.subarray(offset, offset + GUNZIP_CHUNK_BYTES);
			offset += slice.byteLength;
			if (!gunzip.write(slice)) {
				gunzip.once("drain", pump);
				return;
			}
		}
		if (!settled) gunzip.end();
	};

	gunzip.on("data", (chunk: Uint8Array) => {
		if (settled) return;
		decompressed += chunk.byteLength;
		if (decompressed > MAX_ARTIFACT_ARCHIVE_BYTES) {
			fail(
				new InvalidArtifactError(
					`the archive decompresses to more than ${MAX_ARTIFACT_ARCHIVE_BYTES} bytes`,
					"too_large",
				),
			);
			return;
		}
		try {
			onChunk(chunk);
		} catch (error) {
			fail(error);
		}
	});
	gunzip.once("error", (error) => {
		fail(
			InvalidArtifactError.causedBy(
				"the archive is not gzip-compressed",
				error,
			),
		);
	});
	gunzip.once("end", () => {
		if (settled) return;
		settled = true;
		resolve();
	});

	pump();
	return promise;
}

const SPACE = 0x20;

function checkChecksum(header: Uint8Array): void {
	const [checksumStart, checksumEnd] = CHECKSUM;
	const recorded = octal(header.subarray(checksumStart, checksumEnd));
	let sum = 0;
	for (const [index, byte] of header.entries())
		sum += index >= checksumStart && index < checksumEnd ? SPACE : byte;
	if (sum !== recorded)
		throw new InvalidArtifactError(
			"an entry header has a wrong checksum",
			"malformed",
		);
}

function octal(field: Uint8Array): number {
	const digits = text(field).trim();
	if (!/^[0-7]+$/.test(digits))
		throw new InvalidArtifactError(
			"an entry header has no octal number",
			"malformed",
		);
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
