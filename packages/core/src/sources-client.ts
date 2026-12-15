import { z } from "zod";
import { SOURCE_FORMAT, sha256Digest } from "./artifact-format.ts";
import type { Secret } from "./config.ts";
import { systemFailureReason } from "./failure-reason.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { type JsonText, parseJsonText } from "./json-text.ts";
import { isPluginId, PUBLISHER_PATTERN, pluginIdParts } from "./plugin-id.ts";
import { isSemVerVersion } from "./semver-version.ts";

const SOURCE_LIMITS = {
	connectTimeoutMs: 5_000,
	totalTimeoutMs: 15_000,
	maxBytes: 1024 * 1024,
} as const;

const ARTIFACT_TRANSFER_LIMITS = {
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
	readonly optional: Readonly<Record<string, string>>;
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

type ArtifactFetch =
	| { readonly kind: "fetched"; readonly bytes: Uint8Array }
	| {
			readonly kind: "failed";
			readonly reason: ArtifactFailureReason;
			readonly detail: string;
	  };

export type SourceToken = { readonly origin: string; readonly secret: Secret };

export type SourcesClient = {
	fetchSource(url: URL, token: SourceToken | null): Promise<SourceFetch>;
	fetchArtifact(url: URL, token: SourceToken | null): Promise<ArtifactFetch>;
};

export type SourceFetcher = (url: URL, init: RequestInit) => Promise<Response>;

const sourceSchema = z
	.object({
		format: z.literal(SOURCE_FORMAT),
		publisher: z.string().regex(PUBLISHER_PATTERN),
		plugins: z.array(
			z.object({
				id: z.string().refine(isPluginId, "Not a plugin ID"),
				version: z.string().refine(isSemVerVersion, "Not a SemVer version"),
				description: z.string().optional(),
				requires: z.record(z.string(), z.string()).optional(),
				optional: z.record(z.string(), z.string()).optional(),
				artifact: z.object({
					url: z.url({ protocol: /^https?$/ }).refine((value) => {
						const parsed = URL.parse(value);
						return (
							parsed === null ||
							(parsed.username === "" && parsed.password === "")
						);
					}, "An artifact URL may not hold credentials"),
					sha256: sha256Digest,
				}),
			}),
		),
		signature: z.null(),
	})
	.refine(
		({ publisher, plugins }) =>
			plugins.every(({ id }) => pluginIdParts(id).publisher === publisher),
		"Every plugin of a source must belong to its publisher",
	);

const SERVER_ERROR_STATUS = 500;

const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
	301, 302, 303, 307, 308,
]);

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
		token: SourceToken | null,
		{
			limits,
			what,
		}: { readonly limits: TransferLimits; readonly what: string },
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
				const answer = await followed(fetch, url, {
					token,
					signal: aborted.signal,
					onHeaders: cancelConnect,
				});
				if (answer.kind === "failed") return answer;
				response = answer.response;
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
		fetchSource: async (url, token) => {
			const transferred = await transfer(url, token, {
				limits: SOURCE_LIMITS,
				what: "source",
			});
			return transferred.kind === "failed"
				? transferred
				: parsed(url, transferred.bytes);
		},
		fetchArtifact: async (url, token) => {
			const transferred = await transfer(url, token, {
				limits: { ...ARTIFACT_TRANSFER_LIMITS, maxBytes: maxArtifactBytes },
				what: "artifact",
			});
			return transferred.kind === "failed"
				? transferred
				: { kind: "fetched", bytes: transferred.bytes };
		},
	};
}

type Followed =
	| { readonly kind: "answered"; readonly response: Response }
	| TransferFailure;

async function followed(
	fetch: SourceFetcher,
	url: URL,
	{
		token,
		signal,
		onHeaders,
	}: {
		readonly token: SourceToken | null;
		readonly signal: AbortSignal;
		readonly onHeaders: () => void;
	},
): Promise<Followed> {
	let current = url;
	let isTokenDropped = false;
	for (let redirects = 0; ; redirects += 1) {
		isTokenDropped ||= token === null || current.origin !== token.origin;
		const response = await fetch(current, {
			signal,
			redirect: "manual",
			headers:
				isTokenDropped || token === null
					? {}
					: { authorization: `Bearer ${token.secret.reveal()}` },
		});
		const location = response.headers.get("location");
		if (!REDIRECT_STATUSES.has(response.status) || location === null) {
			onHeaders();
			return { kind: "answered", response };
		}
		await response.body?.cancel();
		if (redirects === MAX_REDIRECTS)
			return failed(
				"not_served",
				`${url.href} redirects more than ${MAX_REDIRECTS} times`,
			);
		const next = URL.parse(location, current.href);
		if (next === null)
			return failed("not_served", `${url.href} redirects to an invalid URL`);
		if (
			next.username !== "" ||
			next.password !== "" ||
			(!next.href.startsWith(`${next.protocol}//`) &&
				next.pathname.includes("@"))
		)
			return failed(
				"not_served",
				`${url.href} redirects to a URL with credentials`,
			);
		if (next.protocol !== "http:" && next.protocol !== "https:")
			return failed(
				"not_served",
				`${url.href} redirects to ${
					next.href.startsWith(`${next.protocol}//`) ? next.href : next.protocol
				}, which is not an HTTP or HTTPS URL`,
			);
		current = next;
	}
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
	if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0];
	const bytes = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

function utf8JsonOf(bytes: Uint8Array): JsonText {
	try {
		return parseJsonText(
			new TextDecoder("utf-8", { fatal: true }).decode(bytes),
		);
	} catch (error) {
		// A fatal decoder reports bytes that are no UTF-8 as a TypeError.
		if (error instanceof TypeError) return { parsed: false };
		throw error;
	}
}

function parsed(url: URL, bytes: Uint8Array): SourceFetch {
	const json = utf8JsonOf(bytes);
	if (!json.parsed)
		return failed("invalid", `the source at ${url.href} is not UTF-8 JSON`);
	const source = sourceSchema.safeParse(json.value);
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
				({ id, version, description, requires, optional, artifact }) => ({
					id,
					version,
					description: description ?? null,
					requires: requires ?? {},
					optional: optional ?? {},
					artifact,
				}),
			),
		},
	};
}
