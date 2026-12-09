import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setSystemTimer } from "./hook-timeout.ts";
import { type SourcesClient, sourcesClientOf } from "./sources-client.ts";
import { type FakeSource, startFakeSource } from "./testing/fake-source.ts";
import { type ManualTimer, manualTimer } from "./testing/manual-timer.ts";

const SOURCE_FILE = "workbench-source.json";

const DIGEST = "a".repeat(64);

const ACME_SOURCE = JSON.stringify({
	format: 1,
	publisher: "acme",
	plugins: [
		{
			id: "acme/notes",
			version: "1.2.0",
			description: "Notes with a title and a body",
			requires: {},
			optional: { "acme/tags": "^2.0.0" },
			artifact: {
				url: "https://example.org/acme-notes-1.2.0.tar.gz",
				sha256: DIGEST,
			},
		},
		{
			id: "acme/tasks",
			version: "0.3.1",
			artifact: {
				url: "https://example.org/acme-tasks-0.3.1.tar.gz",
				sha256: DIGEST,
			},
			unknown: "ignored",
		},
	],
	signature: null,
});

let source: FakeSource;
let timer: ManualTimer;
let client: SourcesClient;

beforeEach(() => {
	source = startFakeSource();
	timer = manualTimer();
	client = sourcesClientOf({
		fetch: source.fetch,
		setTimer: timer.setTimer,
		maxArtifactBytes: 1024 * 1024,
	});
});

afterEach(async () => {
	await source.stop();
});

describe("fetching a source", () => {
	test("yields its publisher and plugins, with no required or optional plugins where a plugin lists none and no description where it names none", async () => {
		source.serve(SOURCE_FILE, ACME_SOURCE);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE));

		expect(fetched).toEqual({
			kind: "fetched",
			source: {
				publisher: "acme",
				plugins: [
					{
						id: "acme/notes",
						version: "1.2.0",
						description: "Notes with a title and a body",
						requires: {},
						optional: { "acme/tags": "^2.0.0" },
						artifact: {
							url: "https://example.org/acme-notes-1.2.0.tar.gz",
							sha256: DIGEST,
						},
					},
					{
						id: "acme/tasks",
						version: "0.3.1",
						description: null,
						requires: {},
						optional: {},
						artifact: {
							url: "https://example.org/acme-tasks-0.3.1.tar.gz",
							sha256: DIGEST,
						},
					},
				],
			},
		});
	});

	test("waits 5 seconds for the headers of an answer, then gives up", async () => {
		source.hang(SOURCE_FILE);
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE));
		await source.requestReceived(SOURCE_FILE);
		timer.advanceBy(4_999);
		expect(source.isAbandoned()).toBe(false);

		timer.advanceBy(1);

		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});

	test("waits 15 seconds in total for a document whose body stalls after the headers, then gives up", async () => {
		source.stallAfterHeaders(SOURCE_FILE);
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE));
		await source.answered();
		timer.advanceBy(14_999);
		expect(source.isAbandoned()).toBe(false);

		timer.advanceBy(1);

		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});
});

describe("a source the client cannot use", () => {
	test("times out when the source never answers", async () => {
		source.hang(SOURCE_FILE);
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE));
		await source.requestReceived(SOURCE_FILE);

		timer.expire();

		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});

	test("reports a server error when the source answers with a 5xx status", async () => {
		source.answerWithServerError(SOURCE_FILE);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "server_error" });
	});

	test("reports a document larger than 1 MiB as too large, without reading it to the end", async () => {
		source.serveEndlessly(SOURCE_FILE);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("reports a document declared larger than 1 MiB as too large, without waiting for its body", async () => {
		const declaringOversized = sourcesClientOf({
			fetch: async () =>
				new Response(
					new ReadableStream({ pull: () => new Promise(() => {}) }),
					{
						headers: { "content-length": String(1024 * 1024 + 1) },
					},
				),
			setTimer: timer.setTimer,
			maxArtifactBytes: 1024 * 1024,
		});

		const fetched = await declaringOversized.fetchSource(
			source.urlOf(SOURCE_FILE),
		);

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("reports another status than success as not served", async () => {
		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "not_served" });
	});

	test.each([
		["no JSON", "{"],
		["no source", JSON.stringify({ format: 1 })],
		[
			"a plugin of another publisher",
			ACME_SOURCE.replace('"acme/tasks"', '"globex/tasks"'),
		],
		["a later format", ACME_SOURCE.replace('"format":1', '"format":2')],
	])("reports %s as an invalid source", async (_case, document) => {
		source.serve(SOURCE_FILE, document);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "invalid" });
	});

	test("reports a source no server listens for as unreachable", async () => {
		const url = source.urlOf(SOURCE_FILE);
		await source.stop();
		const offline = sourcesClientOf({
			fetch: (target, init) => fetch(target, init),
			setTimer: setSystemTimer,
			maxArtifactBytes: 1024 * 1024,
		});

		const fetched = await offline.fetchSource(url);

		expect(fetched).toMatchObject({ kind: "failed", reason: "unreachable" });
	});
});

describe("downloading an artifact", () => {
	const ARTIFACT_FILE = "acme-notes-1.2.0.tar.gz";

	test("yields its bytes unchanged", async () => {
		const bytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]);
		source.serve(ARTIFACT_FILE, bytes);

		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toEqual({ kind: "fetched", bytes });
	});

	test("accepts an artifact of exactly the configured size", async () => {
		source.serve(ARTIFACT_FILE, new Uint8Array(1024 * 1024));

		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toMatchObject({ kind: "fetched" });
	});

	test("reports an artifact larger than the configured size as too large", async () => {
		source.serve(ARTIFACT_FILE, new Uint8Array(1024 * 1024 + 1));

		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("accepts an artifact of exactly the configured size from a source that declares no length", async () => {
		const bytes = new Uint8Array(1024 * 1024).fill(0x2a);
		source.serveWithoutLength(ARTIFACT_FILE, bytes);

		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toEqual({ kind: "fetched", bytes });
	});

	test("reports an artifact larger than the configured size as too large while reading it, when the source declares no length", async () => {
		source.serveWithoutLength(ARTIFACT_FILE, new Uint8Array(1024 * 1024 + 1));

		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("reports an artifact declared larger than the configured size as too large, without reading its body", async () => {
		const body = Promise.withResolvers<"read" | "cancelled">();
		const declaringOversized = sourcesClientOf({
			fetch: async () =>
				new Response(
					new ReadableStream(
						{
							pull: () => {
								body.resolve("read");
								return new Promise<void>(() => {});
							},
							cancel: () => body.resolve("cancelled"),
						},
						{ highWaterMark: 0 },
					),
					{ headers: { "content-length": String(1024 * 1024 + 1) } },
				),
			setTimer: timer.setTimer,
			maxArtifactBytes: 1024 * 1024,
		});

		const fetching = declaringOversized.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
		);

		expect(await body.promise).toBe("cancelled");
		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "too_large",
		});
	});

	test("waits 60 seconds in total for an artifact whose body stalls, then gives up", async () => {
		source.stallAfterHeaders(ARTIFACT_FILE);
		const fetching = client.fetchArtifact(source.urlOf(ARTIFACT_FILE));
		await source.answered();
		timer.advanceBy(59_999);
		expect(source.isAbandoned()).toBe(false);

		timer.advanceBy(1);

		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});

	test("reports another status than success as not served", async () => {
		const fetched = await client.fetchArtifact(source.urlOf(ARTIFACT_FILE));

		expect(fetched).toMatchObject({ kind: "failed", reason: "not_served" });
	});
});
