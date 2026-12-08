import { z } from "zod";
import { SOURCE_FORMAT } from "./artifact-format.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { isPluginId, pluginId, pluginIdParts } from "./plugin-id.ts";
import { systemFailureReason } from "./system-error.ts";

/**
 * The limits for fetching a `workbench-source.json`. The connect timeout runs
 * until the status and headers of the answer arrive; the total timeout runs
 * until the whole document is read.
 */
export const SOURCE_LIMITS = {
	connectTimeoutMs: 5_000,
	totalTimeoutMs: 15_000,
	maxBytes: 1024 * 1024,
} as const;

export type SourcePluginOffer = {
	readonly id: string;
	readonly version: string;
	readonly description: string | null;
	readonly requires: Readonly<Record<string, string>>;
	readonly artifact: { readonly url: string; readonly sha256: string };
};

export type FetchedSource = {
	readonly publisher: string;
	readonly plugins: readonly SourcePluginOffer[];
};

export type SourceFailureReason =
	| "timed_out"
	| "server_error"
	| "not_served"
	| "too_large"
	| "invalid"
	| "unreachable";

export type SourceFetch =
	| { readonly kind: "fetched"; readonly source: FetchedSource }
	| {
			readonly kind: "failed";
			readonly reason: SourceFailureReason;
			/** For the operator; may name the URL, never a credential. */
			readonly detail: string;
	  };

/** Fetches the `workbench-source.json` of a publisher; never throws. */
export type SourcesClient = {
	fetchSource(url: URL): Promise<SourceFetch>;
};

export type SourceFetcher = (url: URL, init: RequestInit) => Promise<Response>;

const PUBLISHER_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const sourceSchema = z
	.object({
		format: z.literal(SOURCE_FORMAT),
		publisher: z.string().regex(PUBLISHER_PATTERN),
		plugins: z.array(
			z.object({
				id: z.string().refine(isPluginId, "Not a plugin ID"),
				version: z.string().min(1),
				description: z.string().optional(),
				requires: z.record(z.string(), z.string()).optional(),
				artifact: z.object({
					url: z.url({ protocol: /^https?$/ }),
					sha256: z.string().regex(/^[0-9a-f]{64}$/),
				}),
			}),
		),
		signature: z.null(),
	})
	.refine(
		({ publisher, plugins }) =>
			plugins.every(
				({ id }) => pluginIdParts(pluginId(id)).publisher === publisher,
			),
		"Every plugin of a source must belong to its publisher",
	);

const SERVER_ERROR_STATUS = 500;

type Failure = Extract<SourceFetch, { readonly kind: "failed" }>;

const failed = (reason: SourceFailureReason, detail: string): Failure => ({
	kind: "failed",
	reason,
	detail,
});

export function sourcesClientOf({
	fetch,
	setTimer,
}: {
	readonly fetch: SourceFetcher;
	readonly setTimer: SetTimer;
}): SourcesClient {
	return {
		fetchSource: async (url) => {
			const aborted = new AbortController();
			let hasTimedOut = false;
			const expire = () => {
				hasTimedOut = true;
				aborted.abort();
			};
			const cancelTotal = setTimer(expire, SOURCE_LIMITS.totalTimeoutMs);
			const cancelConnect = setTimer(expire, SOURCE_LIMITS.connectTimeoutMs);
			const failedTransfer = (error: unknown): Failure =>
				hasTimedOut
					? failed(
							"timed_out",
							`${url.href} did not deliver its source within the timeouts of ${SOURCE_LIMITS.connectTimeoutMs} ms to answer and ${SOURCE_LIMITS.totalTimeoutMs} ms in total`,
						)
					: failed(
							"unreachable",
							`${url.href} cannot be fetched (${systemFailureReason(error)})`,
						);
			try {
				let response: Response;
				try {
					response = await fetch(url, { signal: aborted.signal });
				} catch (error) {
					return failedTransfer(error);
				} finally {
					cancelConnect();
				}
				const refusal = refusalOf(url, response);
				if (refusal !== null) {
					await response.body?.cancel();
					return refusal;
				}
				let bytes: Uint8Array | null;
				try {
					bytes = await readLimited(response);
				} catch (error) {
					return failedTransfer(error);
				}
				if (bytes === null)
					return failed(
						"too_large",
						`the source at ${url.href} is larger than ${SOURCE_LIMITS.maxBytes} bytes`,
					);
				return parsed(url, bytes);
			} finally {
				cancelTotal();
			}
		},
	};
}

function refusalOf(url: URL, response: Response): Failure | null {
	if (response.status >= SERVER_ERROR_STATUS)
		return failed(
			"server_error",
			`${url.href} answered with status ${response.status}`,
		);
	if (!response.ok)
		return failed(
			"not_served",
			`${url.href} answered with status ${response.status}`,
		);
	const declared = Number(response.headers.get("content-length"));
	if (declared > SOURCE_LIMITS.maxBytes)
		return failed(
			"too_large",
			`the source at ${url.href} declares ${declared} bytes, more than ${SOURCE_LIMITS.maxBytes}`,
		);
	return null;
}

/** Yields null as soon as the body exceeds the size limit. */
async function readLimited(response: Response): Promise<Uint8Array | null> {
	if (response.body === null) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.byteLength;
		if (length > SOURCE_LIMITS.maxBytes) return null;
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

function parsed(url: URL, bytes: Uint8Array): SourceFetch {
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return failed("invalid", `the source at ${url.href} is not UTF-8 JSON`);
	}
	const source = sourceSchema.safeParse(json);
	if (!source.success)
		return failed(
			"invalid",
			`the source at ${url.href} is not a valid source: ${z.prettifyError(source.error)}`,
		);
	return {
		kind: "fetched",
		source: {
			publisher: source.data.publisher,
			plugins: source.data.plugins.map(
				({ id, version, description, requires, artifact }) => ({
					id,
					version,
					description: description ?? null,
					requires: requires ?? {},
					artifact,
				}),
			),
		},
	};
}
