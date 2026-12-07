const BLOCK_SIZE = 512;

const FILE_MODE = 0o644;

const NAME_LENGTH = 100;

const encoder = new TextEncoder();

/**
 * Packs the files into a gzipped tar archive whose bytes depend on paths and contents only: entries
 * sorted by path, without owner, mode bits or modification time of the build. `Bun.Archive` stamps
 * every entry with the current time, so the same files would give a different digest on each build.
 * Paths are `/`-separated and relative.
 */
export function reproducibleTarball(
	files: ReadonlyMap<string, Uint8Array>,
): Uint8Array {
	const blocks: Uint8Array[] = [];
	const entries = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
	for (const [path, content] of entries) {
		const name = encoder.encode(path);
		if (name.length > NAME_LENGTH) {
			const record = paxPathRecord(path);
			blocks.push(header(encoder.encode("PaxHeader"), record.length, "x"));
			blocks.push(...padded(record));
		}
		blocks.push(header(name.subarray(0, NAME_LENGTH), content.length, "0"));
		blocks.push(...padded(content));
	}
	blocks.push(new Uint8Array(2 * BLOCK_SIZE));
	return Bun.gzipSync(concatenated(blocks));
}

/** A pax record names its own length in decimal, so the length counts its own digits. */
function paxPathRecord(path: string): Uint8Array {
	const rest = encoder.encode(` path=${path}\n`).length;
	let length = rest;
	while (length !== rest + String(length).length)
		length = rest + String(length).length;
	return encoder.encode(`${length} path=${path}\n`);
}

function header(name: Uint8Array, size: number, type: "0" | "x"): Uint8Array {
	const block = new Uint8Array(BLOCK_SIZE);
	block.set(name, 0);
	block.set(octal(FILE_MODE, 8), 100);
	block.set(octal(0, 8), 108);
	block.set(octal(0, 8), 116);
	block.set(octal(size, 12), 124);
	block.set(octal(0, 12), 136);
	block.set(encoder.encode(type), 156);
	block.set(encoder.encode("ustar\u000000"), 257);
	block.fill(0x20, 148, 156);
	const checksum = block.reduce((sum, byte) => sum + byte, 0);
	block.set(
		encoder.encode(`${checksum.toString(8).padStart(6, "0")}\u0000 `),
		148,
	);
	return block;
}

/** A numeric field of a tar header: zero-padded octal digits, terminated by NUL. */
function octal(value: number, width: number): Uint8Array {
	return encoder.encode(`${value.toString(8).padStart(width - 1, "0")}\u0000`);
}

function padded(content: Uint8Array): readonly Uint8Array[] {
	const rest = content.length % BLOCK_SIZE;
	return rest === 0 ? [content] : [content, new Uint8Array(BLOCK_SIZE - rest)];
}

function concatenated(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const whole = new Uint8Array(
		parts.reduce((length, part) => length + part.length, 0),
	);
	let offset = 0;
	for (const part of parts) {
		whole.set(part, offset);
		offset += part.length;
	}
	return whole;
}
