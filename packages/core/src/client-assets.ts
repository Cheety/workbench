import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BunFile } from "bun";
import { systemFailureReason } from "./system-error.ts";

/** Where `bun run build` writes the client and the instance reads it from. */
export const BUILT_CLIENT_DIRECTORY = fileURLToPath(
	new URL("../../../dist/client/", import.meta.url),
);

export const CLIENT_INDEX_FILE = "index.html";

export const CLIENT_ASSETS_DIRECTORY = "assets";

const SHELL_PATH = "/";

const ASSET_PATH_PREFIX = `/${CLIENT_ASSETS_DIRECTORY}/`;

const CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data:",
	"connect-src 'self'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
].join("; ");

const IMMUTABLE = "public, max-age=31536000, immutable";

const MISSING_DIRECTORY_REASONS: ReadonlySet<string> = new Set([
	"ENOENT",
	"ENOTDIR",
]);

/** The built client: the page of the shell and the files it loads, by name. */
export type ClientAssets = {
	readonly index: BunFile;
	readonly assets: ReadonlyMap<string, BunFile>;
};

/**
 * Reads the bundle that `buildClient()` wrote into the directory, or `null`
 * if the directory holds no complete bundle: no page of the shell or no
 * directory of its assets.
 */
export async function loadClientAssets(
	directory: string,
): Promise<ClientAssets | null> {
	const index = Bun.file(join(directory, CLIENT_INDEX_FILE));
	if (!(await index.exists())) return null;
	const assetsDirectory = join(directory, CLIENT_ASSETS_DIRECTORY);
	const names = await entriesOf(assetsDirectory);
	if (names === null) return null;
	return {
		index,
		assets: new Map(
			names
				.filter((entry) => entry.isFile())
				.map((entry) => [
					entry.name,
					Bun.file(join(assetsDirectory, entry.name)),
				]),
		),
	};
}

async function entriesOf(directory: string) {
	try {
		return await readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (MISSING_DIRECTORY_REASONS.has(systemFailureReason(error))) return null;
		throw error;
	}
}

/**
 * The response for a path of the shell, or `undefined` for a path that is
 * neither its page nor one of its assets. Assets are looked up by name in the
 * bundle, so no path leads to another file.
 */
export function clientResponse(
	client: ClientAssets,
	path: string,
): Response | undefined {
	if (path === SHELL_PATH)
		return new Response(client.index, {
			headers: {
				"Content-Type": "text/html;charset=utf-8",
				"Cache-Control": "no-cache",
				"Content-Security-Policy": CONTENT_SECURITY_POLICY,
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	if (!path.startsWith(ASSET_PATH_PREFIX)) return undefined;
	const asset = client.assets.get(path.slice(ASSET_PATH_PREFIX.length));
	if (asset === undefined) return undefined;
	return new Response(asset, {
		headers: {
			"Cache-Control": IMMUTABLE,
			"X-Content-Type-Options": "nosniff",
		},
	});
}
