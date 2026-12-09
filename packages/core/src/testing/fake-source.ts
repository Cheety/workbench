import { join } from "node:path";
import type { SourceFetcher, SourcesClient } from "../sources-client.ts";

const OVERSIZED_CHUNK_BYTES = 64 * 1024;

const NOT_SERVED = 404;

const SERVER_ERROR = 503;

/**
 * A source of a publisher on 127.0.0.1 that serves files byte for byte, as a
 * release with its assets would, and can be made to misbehave for one path.
 */
export type FakeSource = {
	urlOf(path: string): URL;
	serve(path: string, bytes: Uint8Array | string): void;
	/** Serves every file of the directory under its name. */
	serveDirectory(directory: string): Promise<void>;
	answerWithServerError(path: string): void;
	/** Accepts requests for the path but never answers them. */
	hang(path: string): void;
	/** Streams an endless body without Content-Length for the path. */
	serveEndlessly(path: string): void;
	/** The path of every request so far, in the order they arrived. */
	requestedPaths(): readonly string[];
	stop(): Promise<void>;
};

type Behavior =
	| { readonly kind: "file"; readonly bytes: Uint8Array }
	| { readonly kind: "server_error" }
	| { readonly kind: "hang" }
	| { readonly kind: "endless" };

export function startFakeSource(): FakeSource {
	const behaviors = new Map<string, Behavior>();
	const hanging: Array<() => void> = [];
	const requested: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const { pathname } = new URL(request.url);
			requested.push(pathname.slice(1));
			const behavior = behaviors.get(pathname);
			if (behavior === undefined)
				return new Response(null, { status: NOT_SERVED });
			switch (behavior.kind) {
				case "file":
					return new Response(behavior.bytes);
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
		requestedPaths: () => [...requested],
		stop: async () => {
			for (const answer of hanging.splice(0)) answer();
			await server.stop(true);
		},
	};
}

function endlessBody(): ReadableStream<Uint8Array> {
	const chunk = new Uint8Array(OVERSIZED_CHUNK_BYTES).fill(0x20);
	return new ReadableStream({
		pull: (controller) => controller.enqueue(chunk),
	});
}

/** A sources client for instances that never add a source in a test. */
export const OFFLINE_SOURCES: SourcesClient = {
	fetchSource: async (url) => ({
		kind: "failed",
		reason: "unreachable",
		detail: `${url.href} cannot be fetched, since the test instance is offline`,
	}),
};

/** A fetch for composed test instances that never add a source. */
export const OFFLINE_SOURCE_FETCH: SourceFetcher = () =>
	Promise.reject(new Error("the test instance is offline"));
