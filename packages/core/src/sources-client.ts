import { z } from "zod";
import { SOURCE_FORMAT } from "./artifact-format.ts";
import type { SetTimer } from "./hook-timeout.ts";
import {
	isPluginId,
	PUBLISHER_PATTERN,
	pluginId,
	pluginIdParts,
} from "./plugin-id.ts";
import { systemFailureReason } from "./system-error.ts";

export const SOURCE_LIMITS = {
	connectTimeoutMs: 5_000,
	totalTimeoutMs: 15_000,
	maxBytes: 1024 * 1024,
} as const;

/** The limits of downloading an artifact; its size limit is configured, see `PLUGIN_ARTIFACT_MAX_BYTES`. */
export const ARTIFACT_TRANSFER_LIMITS = {
	connectTimeoutMs: 5_000,
	totalTimeoutMs: 60_000,
} as const;

type TransferLimits = {
	readonly connectTimeoutMs: number;
	readonly totalTimeoutMs: number;
	readonly maxBytes: number;
};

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
			readonly detail: string;
	  };

export type ArtifactFailureReason = Exclude<SourceFailureReason, "invalid">;

export type ArtifactFetch =
	| { readonly kind: "fetched"; readonly bytes: Uint8Array }
	| {
			readonly kind: "failed";
			readonly reason: ArtifactFailureReason;
			readonly detail: string;
	  };

export type SourcesClient = {
	fetchSource(url: URL): Promise<SourceFetch>;
	/** Downloads the artifact at `url`, at most the configured number of bytes; it neither unpacks nor checks it. */
	fetchArtifact(url: URL): Promise<ArtifactFetch>;
};

export type SourceFetcher = (url: URL, init: RequestInit) => Promise<Response>;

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

type TransferFailure = {
	readonly kind: "failed";
	readonly reason: ArtifactFailureReason;
	readonly detail: string;
};

type Transfer =
	| { readonly kind: "transferred"; readonly bytes: Uint8Array }
	| TransferFailure;

const failed = <Reason extends SourceFailureReason>(
	reason: Reason,
	detail: string,
): {
	readonly kind: "failed";
	readonly reason: Reason;
	readonly detail: string;
} => ({ kind: "failed", reason, detail });

export function sourcesClientOf({
	fetch,
	setTimer,
	maxArtifactBytes,
}: {
	readonly fetch: SourceFetcher;
	readonly setTimer: SetTimer;
	readonly maxArtifactBytes: number;
}): SourcesClient {
	const transfer = async (
		url: URL,
		limits: TransferLimits,
		what: string,
	): Promise<Transfer> => {
		const aborted = new AbortController();
		let hasTimedOut = false;
		const expire = () => {
			hasTimedOut = true;
			aborted.abort();
		};
		const cancelTotal = setTimer(expire, limits.totalTimeoutMs);
		const cancelConnect = setTimer(expire, limits.connectTimeoutMs);
		const failedTransfer = (error: unknown): TransferFailure =>
			hasTimedOut
				? failed(
						"timed_out",
						`${url.href} did not deliver its ${what} within the timeouts of ${limits.connectTimeoutMs} ms to answer and ${limits.totalTimeoutMs} ms in total`,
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
			const refusal = refusalOf(url, response, limits.maxBytes, what);
			if (refusal !== null) {
				await response.body?.cancel();
				return refusal;
			}
			let bytes: Uint8Array | null;
			try {
				bytes = await readLimited(response, limits.maxBytes);
			} catch (error) {
				return failedTransfer(error);
			}
			if (bytes === null)
				return failed(
					"too_large",
					`the ${what} at ${url.href} is larger than ${limits.maxBytes} bytes`,
				);
			return { kind: "transferred", bytes };
		} finally {
			cancelTotal();
		}
	};
	return {
		fetchSource: async (url) => {
			const transferred = await transfer(url, SOURCE_LIMITS, "source");
			return transferred.kind === "failed"
				? transferred
				: parsed(url, transferred.bytes);
		},
		fetchArtifact: async (url) => {
			const transferred = await transfer(
				url,
				{ ...ARTIFACT_TRANSFER_LIMITS, maxBytes: maxArtifactBytes },
				"artifact",
			);
			return transferred.kind === "failed"
				? transferred
				: { kind: "fetched", bytes: transferred.bytes };
		},
	};
}

function refusalOf(
	url: URL,
	response: Response,
	maxBytes: number,
	what: string,
): TransferFailure | null {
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
	if (declared > maxBytes)
		return failed(
			"too_large",
			`the ${what} at ${url.href} declares ${declared} bytes, more than ${maxBytes}`,
		);
	return null;
}

async function readLimited(
	response: Response,
	maxBytes: number,
): Promise<Uint8Array | null> {
	if (response.body === null) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.byteLength;
		if (length > maxBytes) return null;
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
