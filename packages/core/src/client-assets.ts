import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { BunFile } from "bun";
import { z } from "zod";
import {
	type PluginClient,
	pluginClientSchema,
} from "./client/client-catalog.ts";
import { POPOUT_PATH } from "./client/docking/popout.ts";
import {
	SERVICE_WORKER_PATH,
	SHELL_PATH,
	WEB_APP_MANIFEST_PATH,
} from "./client/shell-release.ts";
import { parseJsonText } from "./json-text.ts";
import { systemFailureReason } from "./system-error.ts";

export const CLIENT_INDEX_FILE = "index.html";

export const CLIENT_ASSETS_DIRECTORY = "assets";

export const CLIENT_CATALOGS_FILE = "catalogs.json";

export const CLIENT_WEB_APP_MANIFEST_FILE = WEB_APP_MANIFEST_PATH.slice(1);

export const CLIENT_SERVICE_WORKER_FILE = SERVICE_WORKER_PATH.slice(1);

const POPOUT_PAGE =
	'<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>';

export const ASSET_PATH_PREFIX = `/${CLIENT_ASSETS_DIRECTORY}/`;

const IMPORT_MAP = /<script type="importmap">(.*?)<\/script>/s;

/** Allows the import map of the shell page, the only inline script, by its digest. */
function contentSecurityPolicyFor(page: string): string {
	const [, importMap] = IMPORT_MAP.exec(page) ?? [];
	const scripts =
		importMap === undefined
			? "script-src 'self'"
			: `script-src 'self' 'sha256-${new Bun.CryptoHasher("sha256").update(importMap).digest("base64")}'`;
	return [
		"default-src 'self'",
		scripts,
		"style-src 'self'",
		"img-src 'self' data:",
		"connect-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; ");
}

const IMMUTABLE = "public, max-age=31536000, immutable";

const MISSING_DIRECTORY_REASONS: ReadonlySet<string> = new Set([
	"ENOENT",
	"ENOTDIR",
]);

const catalogsSchema = z.record(z.string(), pluginClientSchema);

export type ClientAssets = {
	readonly index: BunFile;
	readonly contentSecurityPolicy: string;
	readonly webAppManifest: BunFile;
	readonly serviceWorker: BunFile;
	readonly assets: ReadonlyMap<string, BunFile>;
	readonly catalogs: ReadonlyMap<string, PluginClient>;
};

export async function loadClientAssets(
	directory: string,
): Promise<ClientAssets | null> {
	const index = Bun.file(join(directory, CLIENT_INDEX_FILE));
	const webAppManifest = Bun.file(
		join(directory, CLIENT_WEB_APP_MANIFEST_FILE),
	);
	const serviceWorker = Bun.file(join(directory, CLIENT_SERVICE_WORKER_FILE));
	for (const file of [index, webAppManifest, serviceWorker])
		if (!(await file.exists())) return null;
	const catalogs = await catalogsIn(join(directory, CLIENT_CATALOGS_FILE));
	if (catalogs === null) return null;
	const assetsDirectory = join(directory, CLIENT_ASSETS_DIRECTORY);
	const names = await entriesOf(assetsDirectory);
	if (names === null) return null;
	return {
		index,
		contentSecurityPolicy: contentSecurityPolicyFor(await index.text()),
		webAppManifest,
		serviceWorker,
		assets: new Map(
			names
				.filter((entry) => entry.isFile())
				.map((entry) => [
					entry.name,
					Bun.file(join(assetsDirectory, entry.name)),
				]),
		),
		catalogs,
	};
}

async function catalogsIn(
	path: string,
): Promise<ReadonlyMap<string, PluginClient> | null> {
	const file = Bun.file(path);
	if (!(await file.exists())) return null;
	const json = parseJsonText(await file.text());
	if (!json.parsed) return null;
	const parsed = catalogsSchema.safeParse(json.value);
	if (!parsed.success) return null;
	return new Map(Object.entries(parsed.data));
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
	if (path === SHELL_PATH) return pageResponse(client, client.index);
	if (path === POPOUT_PATH) return pageResponse(client, POPOUT_PAGE);
	if (path === WEB_APP_MANIFEST_PATH)
		return uncachedResponse(client.webAppManifest, "application/manifest+json");
	if (path === SERVICE_WORKER_PATH)
		return uncachedResponse(client.serviceWorker, "text/javascript");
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

function pageResponse(
	{ contentSecurityPolicy }: ClientAssets,
	page: BunFile | string,
): Response {
	return new Response(page, {
		headers: {
			"Content-Type": "text/html;charset=utf-8",
			"Cache-Control": "no-cache",
			"Content-Security-Policy": contentSecurityPolicy,
			"X-Content-Type-Options": "nosniff",
			"Referrer-Policy": "no-referrer",
		},
	});
}

function uncachedResponse(file: BunFile, contentType: string): Response {
	return new Response(file, {
		headers: {
			"Content-Type": contentType,
			"Cache-Control": "no-cache",
			"X-Content-Type-Options": "nosniff",
		},
	});
}
