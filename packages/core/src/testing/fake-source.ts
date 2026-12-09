import { join } from "node:path";
import type { SourceFetcher, SourcesClient } from "../sources-client.ts";

const CHUNK_BYTES = 64 * 1024;

const NOT_SERVED = 404;

const SERVER_ERROR = 503;

export type FakeSource = {
	urlOf(path: string): URL;
	serve(path: string, bytes: Uint8Array | string): void;
	serveAfter(
		path: string,
		bytes: Uint8Array,
		before: () => Promise<void>,
	): void;
	serveWithoutLength(path: string, bytes: Uint8Array): void;
	serveDirectory(directory: string): Promise<void>;
	answerWithServerError(path: string): void;
	hang(path: string): void;
	serveEndlessly(path: string): void;
	stallAfterHeaders(path: string): void;
	requestedPaths(): readonly string[];
	requestReceived(path: string): Promise<void>;
	readonly fetch: SourceFetcher;
	answered(): Promise<void>;
	isAbandoned(): boolean;
	stop(): Promise<void>;
};

type Behavior =
	| { readonly kind: "file"; readonly bytes: Uint8Array }
	| {
			readonly kind: "file_after";
			readonly bytes: Uint8Array;
			readonly before: () => Promise<void>;
	  }
	| { readonly kind: "file_without_length"; readonly bytes: Uint8Array }
	| { readonly kind: "server_error" }
	| { readonly kind: "hang" }
	| { readonly kind: "endless" }
	| { readonly kind: "stalled" };

export function startFakeSource(): FakeSource {
	const behaviors = new Map<string, Behavior>();
	const hanging: Array<() => void> = [];
	const requested: string[] = [];
	const arrivals = new Map<string, PromiseWithResolvers<void>>();
	const arrivalOf = (path: string) => {
		const known = arrivals.get(path);
		if (known !== undefined) return known;
		const arrival = Promise.withResolvers<void>();
		arrivals.set(path, arrival);
		return arrival;
	};
	const signals: AbortSignal[] = [];
	const answers = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			requested.push(pathname.slice(1));
			arrivalOf(pathname.slice(1)).resolve();
			const behavior = behaviors.get(pathname);
			if (behavior === undefined)
				return new Response(null, { status: NOT_SERVED });
			switch (behavior.kind) {
				case "file":
					return new Response(behavior.bytes);
				case "file_after":
					return behavior.before().then(() => new Response(behavior.bytes));
				case "file_without_length":
					return new Response(chunkedBody(behavior.bytes));
				case "server_error":
					return new Response("unavailable", { status: SERVER_ERROR });
				case "hang":
					return new Promise<Response>((resolve) => {
						hanging.push(() =>
							resolve(new Response(null, { status: SERVER_ERROR })),
						);
					});
				case "endless":
					return new Response(endlessBody());
				case "stalled":
					return new Response(stalledBody());
			}
		},
	});
	const set = (path: string, behavior: Behavior) =>
		behaviors.set(`/${path}`, behavior);
	return {
		urlOf: (path) => new URL(path, server.url),
		serve: (path, bytes) =>
			set(path, {
				kind: "file",
				bytes:
					typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
			}),
		serveAfter: (path, bytes, before) =>
			set(path, { kind: "file_after", bytes, before }),
		serveWithoutLength: (path, bytes) =>
			set(path, { kind: "file_without_length", bytes }),
		serveDirectory: async (directory) => {
			for (const name of await Array.fromAsync(
				new Bun.Glob("*").scan({ cwd: directory }),
			))
				set(name, {
					kind: "file",
					bytes: await Bun.file(join(directory, name)).bytes(),
				});
		},
		answerWithServerError: (path) => set(path, { kind: "server_error" }),
		hang: (path) => set(path, { kind: "hang" }),
		serveEndlessly: (path) => set(path, { kind: "endless" }),
		stallAfterHeaders: (path) => set(path, { kind: "stalled" }),
		requestedPaths: () => [...requested],
		requestReceived: (path) => arrivalOf(path).promise,
		fetch: (url, init) => {
			if (init.signal) signals.push(init.signal);
			const response = fetch(url, init);
			response.then(
				() => answers.resolve(),
				() => {},
			);
			return response;
		},
		answered: () => answers.promise,
		isAbandoned: () => signals.some(({ aborted }) => aborted),
		stop: async () => {
			for (const answer of hanging.splice(0)) answer();
			await server.stop(true);
		},
	};
}

function endlessBody(): ReadableStream<Uint8Array> {
	const chunk = new Uint8Array(CHUNK_BYTES).fill(0x20);
	return new ReadableStream({
		pull: (controller) => controller.enqueue(chunk),
	});
}

// A stream that yields its chunks one pull at a time makes Bun.serve answer
// with Transfer-Encoding: chunked instead of a Content-Length, as a server
// does that streams a file whose size it does not announce.
function chunkedBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream({
		pull: (controller) => {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(bytes.slice(offset, offset + CHUNK_BYTES));
			offset += CHUNK_BYTES;
		},
	});
}

function stalledBody(): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start: (controller) => controller.enqueue(new Uint8Array([0x20])),
		pull: () => new Promise<void>(() => {}),
	});
}

export const OFFLINE_SOURCES: SourcesClient = {
	fetchSource: async (url) => ({
		kind: "failed",
		reason: "unreachable",
		detail: `${url.href} cannot be fetched, since the test instance is offline`,
	}),
	fetchArtifact: async (url) => ({
		kind: "failed",
		reason: "unreachable",
		detail: `${url.href} cannot be fetched, since the test instance is offline`,
	}),
};

export const OFFLINE_SOURCE_FETCH: SourceFetcher = () =>
	Promise.reject(new Error("the test instance is offline"));
