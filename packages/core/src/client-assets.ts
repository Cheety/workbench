import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { BunFile } from "bun";
import { POPOUT_PATH } from "./client/docking/popout.ts";
import { systemFailureReason } from "./system-error.ts";

export const CLIENT_INDEX_FILE = "index.html";

export const CLIENT_ASSETS_DIRECTORY = "assets";

const SHELL_PATH = "/";

// The docking layout moves the view and the stylesheets of the shell into this
// page once it has loaded; it needs nothing of its own.
const POPOUT_PAGE =
	'<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>';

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

export type ClientAssets = {
	readonly index: BunFile;
	readonly assets: ReadonlyMap<string, BunFile>;
};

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

export function clientResponse(
	client: ClientAssets,
	path: string,
): Response | undefined {
	if (path === SHELL_PATH) return pageResponse(client.index);
	if (path === POPOUT_PATH) return pageResponse(POPOUT_PAGE);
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

function pageResponse(page: BunFile | string): Response {
	return new Response(page, {
		headers: {
			"Content-Type": "text/html;charset=utf-8",
			"Cache-Control": "no-cache",
			"Content-Security-Policy": CONTENT_SECURITY_POLICY,
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		},
	});
}
