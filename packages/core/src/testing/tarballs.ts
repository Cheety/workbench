const BLOCK = 512;

export type TarEntryType = "0" | "1" | "2" | "3" | "5" | "6" | "x";

export type TarEntry = {
	readonly path: string;
	readonly type?: TarEntryType;
	readonly content?: string | Uint8Array;
	readonly linkTarget?: string;
	readonly prefix?: string;
};

const encoder = new TextEncoder();

function header(entry: TarEntry, size: number): Uint8Array {
	const block = new Uint8Array(BLOCK);
	const put = (offset: number, length: number, text: string) =>
		block.set(encoder.encode(text).subarray(0, length), offset);
	put(0, 100, entry.path);
	put(100, 8, "0000644\0");
	put(108, 8, "0000000\0");
	put(116, 8, "0000000\0");
	put(124, 12, `${size.toString(8).padStart(11, "0")}\0`);
	put(136, 12, "00000000000\0");
	put(148, 8, "        ");
	put(156, 1, entry.type ?? "0");
	put(157, 100, entry.linkTarget ?? "");
	put(257, 6, "ustar\0");
	put(263, 2, "00");
	put(345, 155, entry.prefix ?? "");
	const checksum = block.reduce((sum, byte) => sum + byte, 0);
	put(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
	return block;
}

function padded(content: Uint8Array): Uint8Array {
	const length = Math.ceil(content.length / BLOCK) * BLOCK;
	const block = new Uint8Array(length);
	block.set(content);
	return block;
}

/** A tar archive with exactly the given entries, safe or not, without compression. */
export function tarArchive(
	entries: readonly TarEntry[],
): Uint8Array<ArrayBuffer> {
	const parts: Uint8Array[] = [];
	for (const entry of entries) {
		const content =
			typeof entry.content === "string"
				? encoder.encode(entry.content)
				: (entry.content ?? new Uint8Array());
		parts.push(header(entry, content.length), padded(content));
	}
	parts.push(new Uint8Array(BLOCK * 2));
	const archive = new Uint8Array(
		parts.reduce((total, part) => total + part.length, 0),
	);
	let offset = 0;
	for (const part of parts) {
		archive.set(part, offset);
		offset += part.length;
	}
	return archive;
}

/** A gzip-compressed tar archive with exactly the given entries. */
export function tarball(entries: readonly TarEntry[]): Uint8Array<ArrayBuffer> {
	return Bun.gzipSync(tarArchive(entries));
}

/** A pax extended header that names the path of the entry after it. */
export function paxPath(path: string): TarEntry {
	const record = (length: number) => `${length} path=${path}\n`;
	let length = record(0).length;
	while (record(length).length !== length) length = record(length).length;
	return { path: "PaxHeader", type: "x", content: record(length) };
}

const ZEROS_PER_MEMBER = 16 * 1024 * 1024;

/**
 * Gzip that decompresses to `length` zero bytes, as a few kilobytes of
 * concatenated gzip members instead of one compression of the whole length.
 */
export function gzippedZeros(length: number): Uint8Array<ArrayBuffer> {
	const full = Bun.gzipSync(new Uint8Array(ZEROS_PER_MEMBER));
	const rest = Bun.gzipSync(new Uint8Array(length % ZEROS_PER_MEMBER));
	const members = [
		...Array.from(
			{ length: Math.floor(length / ZEROS_PER_MEMBER) },
			() => full,
		),
		rest,
	];
	const bytes = new Uint8Array(
		members.reduce((total, member) => total + member.length, 0),
	);
	let offset = 0;
	for (const member of members) {
		bytes.set(member, offset);
		offset += member.length;
	}
	return bytes;
}
