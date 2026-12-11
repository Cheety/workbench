import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import {
	type SourceFetcher,
	type SourcesClient,
	type SourceToken,
	sourcesClientOf,
} from "./sources-client.ts";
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

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE), null);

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
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE), null);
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
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE), null);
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
		const fetching = client.fetchSource(source.urlOf(SOURCE_FILE), null);
		await source.requestReceived(SOURCE_FILE);

		timer.expire();

		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});

	test("reports a server error when the source answers with a 5xx status", async () => {
		source.answerWithServerError(SOURCE_FILE);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE), null);

		expect(fetched).toMatchObject({ kind: "failed", reason: "server_error" });
	});

	test("reports a document larger than 1 MiB as too large, without reading it to the end", async () => {
		source.serveEndlessly(SOURCE_FILE);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE), null);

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
			null,
		);

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("reports another status than success as not served", async () => {
		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE), null);

		expect(fetched).toMatchObject({ kind: "failed", reason: "not_served" });
	});

	test.each([
		["no JSON", "{"],
		["no source", JSON.stringify({ format: 1 })],
		[
			"a plugin of another publisher",
			ACME_SOURCE.replace('"acme/tasks"', '"globex/tasks"'),
		],
		[
			"a plugin with credentials in its artifact URL",
			ACME_SOURCE.replace(
				"https://example.org/acme-notes-1.2.0.tar.gz",
				"https://acme:s3cr3t@example.org/acme-notes-1.2.0.tar.gz",
			),
		],
		[
			"an unparseable artifact URL",
			ACME_SOURCE.replace(
				"https://example.org/acme-notes-1.2.0.tar.gz",
				"not-a-url",
			),
		],
		[
			"an unparseable artifact URL with credentials",
			ACME_SOURCE.replace(
				"https://example.org/acme-notes-1.2.0.tar.gz",
				"https://acme:s3cr3t@example.org:99999/acme-notes-1.2.0.tar.gz",
			),
		],
		["a later format", ACME_SOURCE.replace('"format":1', '"format":2')],
	])("reports %s as an invalid source", async (_case, document) => {
		source.serve(SOURCE_FILE, document);

		const fetched = await client.fetchSource(source.urlOf(SOURCE_FILE), null);

		expect(fetched).toMatchObject({ kind: "failed", reason: "invalid" });
		expect(JSON.stringify(fetched)).not.toContain("s3cr3t");
	});

	test("reports a source no server listens for as unreachable", async () => {
		const url = source.urlOf(SOURCE_FILE);
		await source.stop();
		const offline = sourcesClientOf({
			fetch: (target, init) => fetch(target, init),
			setTimer: setSystemTimer,
			maxArtifactBytes: 1024 * 1024,
		});

		const fetched = await offline.fetchSource(url, null);

		expect(fetched).toMatchObject({ kind: "failed", reason: "unreachable" });
	});
});

describe("downloading an artifact", () => {
	const ARTIFACT_FILE = "acme-notes-1.2.0.tar.gz";

	test("yields its bytes unchanged", async () => {
		const bytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff]);
		source.serve(ARTIFACT_FILE, bytes);

		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

		expect(fetched).toEqual({ kind: "fetched", bytes });
	});

	test("accepts an artifact of exactly the configured size", async () => {
		source.serve(ARTIFACT_FILE, new Uint8Array(1024 * 1024));

		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

		expect(fetched).toMatchObject({ kind: "fetched" });
	});

	test("reports an artifact larger than the configured size as too large", async () => {
		source.serve(ARTIFACT_FILE, new Uint8Array(1024 * 1024 + 1));

		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("accepts an artifact of exactly the configured size from a source that declares no length", async () => {
		const bytes = new Uint8Array(1024 * 1024).fill(0x2a);
		source.serveWithoutLength(ARTIFACT_FILE, bytes);

		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

		expect(fetched).toEqual({ kind: "fetched", bytes });
	});

	test("reports an artifact larger than the configured size as too large while reading it, when the source declares no length", async () => {
		source.serveWithoutLength(ARTIFACT_FILE, new Uint8Array(1024 * 1024 + 1));

		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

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
			null,
		);

		expect(await body.promise).toBe("cancelled");
		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "too_large",
		});
	});

	test("waits 60 seconds in total for an artifact whose body stalls, then gives up", async () => {
		source.stallAfterHeaders(ARTIFACT_FILE);
		const fetching = client.fetchArtifact(source.urlOf(ARTIFACT_FILE), null);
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
		const fetched = await client.fetchArtifact(
			source.urlOf(ARTIFACT_FILE),
			null,
		);

		expect(fetched).toMatchObject({ kind: "failed", reason: "not_served" });
	});
});

describe("a private source", () => {
	const TOKEN = "s3cr3t-source-token";

	const ARTIFACT_FILE = "acme-notes-1.2.0.tar.gz";

	let foreign: FakeSource;

	beforeEach(() => {
		foreign = startFakeSource();
	});

	afterEach(async () => {
		await foreign.stop();
	});

	const tokenFor = (url: URL, token = TOKEN): SourceToken => ({
		origin: url.origin,
		secret: new Secret(token),
	});

	test("yields its plugins to the client that sends its token", async () => {
		source.requireToken(TOKEN);
		source.serve(SOURCE_FILE, ACME_SOURCE);
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, tokenFor(url));

		expect(fetched).toMatchObject({
			kind: "fetched",
			source: { publisher: "acme" },
		});
	});

	test.each([
		["no token", null],
		["another token", "wrong-token"],
	])("yields nothing to a client that sends %s", async (_case, token) => {
		source.requireToken(TOKEN);
		source.serve(SOURCE_FILE, ACME_SOURCE);
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(
			url,
			token === null ? null : tokenFor(url, token),
		);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} answered with status 401`,
		});
	});

	test("sends the token as a bearer token to the origin of the source", async () => {
		source.serve(SOURCE_FILE, ACME_SOURCE);
		const url = source.urlOf(SOURCE_FILE);

		await client.fetchSource(url, tokenFor(url));

		expect(source.authorizationsOf(SOURCE_FILE)).toEqual([`Bearer ${TOKEN}`]);
	});

	test("keeps the token on a redirect within the origin of the source", async () => {
		source.serve("moved/workbench-source.json", ACME_SOURCE);
		source.redirect(SOURCE_FILE, source.urlOf("moved/workbench-source.json"));
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, tokenFor(url));

		expect(fetched).toMatchObject({ kind: "fetched" });
		expect(source.authorizationsOf("moved/workbench-source.json")).toEqual([
			`Bearer ${TOKEN}`,
		]);
	});

	test("drops the token when the source redirects to another host", async () => {
		foreign.serve(SOURCE_FILE, ACME_SOURCE);
		source.redirect(SOURCE_FILE, foreign.urlOf(SOURCE_FILE));
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, tokenFor(url));

		expect(fetched).toMatchObject({ kind: "fetched" });
		expect(foreign.authorizationsOf(SOURCE_FILE)).toEqual([null]);
	});

	test("drops the token for good once a redirect has left the origin of the source", async () => {
		source.serve("back/workbench-source.json", ACME_SOURCE);
		foreign.redirect(SOURCE_FILE, source.urlOf("back/workbench-source.json"));
		source.redirect(SOURCE_FILE, foreign.urlOf(SOURCE_FILE));
		const url = source.urlOf(SOURCE_FILE);

		await client.fetchSource(url, tokenFor(url));

		expect(source.authorizationsOf("back/workbench-source.json")).toEqual([
			null,
		]);
	});

	test("drops the token when the source redirects from HTTPS to HTTP on the same host", async () => {
		const secure = recordingFetcher({
			"https://source.test/workbench-source.json": () =>
				redirectTo("http://source.test/workbench-source.json"),
			"http://source.test/workbench-source.json": () =>
				new Response(ACME_SOURCE),
		});
		const url = new URL("https://source.test/workbench-source.json");

		const fetched = await clientOver(secure.fetch).fetchSource(
			url,
			tokenFor(url),
		);

		expect(fetched).toMatchObject({ kind: "fetched" });
		expect(secure.requests()).toEqual([
			{
				url: "https://source.test/workbench-source.json",
				authorization: `Bearer ${TOKEN}`,
			},
			{ url: "http://source.test/workbench-source.json", authorization: null },
		]);
	});

	test.each([
		[
			"/other/workbench-source.json",
			"https://source.test/other/workbench-source.json",
		],
		["../moved.json", "https://source.test/private/moved.json"],
	])(
		"resolves the relative redirect %s against the source and keeps the token there",
		async (location, resolved) => {
			const secure = recordingFetcher({
				"https://source.test/private/acme/workbench-source.json": () =>
					redirectTo(location),
				[resolved]: () => new Response(ACME_SOURCE),
			});
			const url = new URL(
				"https://source.test/private/acme/workbench-source.json",
			);

			const fetched = await clientOver(secure.fetch).fetchSource(
				url,
				tokenFor(url),
			);

			expect(fetched).toMatchObject({ kind: "fetched" });
			expect(secure.requests().at(-1)).toEqual({
				url: resolved,
				authorization: `Bearer ${TOKEN}`,
			});
		},
	);

	test("sends the token for an artifact at the origin of the source", async () => {
		source.serve(ARTIFACT_FILE, new Uint8Array([1, 2, 3]));
		const token = tokenFor(source.urlOf(SOURCE_FILE));

		await client.fetchArtifact(source.urlOf(ARTIFACT_FILE), token);

		expect(source.authorizationsOf(ARTIFACT_FILE)).toEqual([`Bearer ${TOKEN}`]);
	});

	test("sends no token for an artifact on another host", async () => {
		foreign.serve(ARTIFACT_FILE, new Uint8Array([1, 2, 3]));
		const token = tokenFor(source.urlOf(SOURCE_FILE));

		const fetched = await client.fetchArtifact(
			foreign.urlOf(ARTIFACT_FILE),
			token,
		);

		expect(fetched).toEqual({
			kind: "fetched",
			bytes: new Uint8Array([1, 2, 3]),
		});
		expect(foreign.authorizationsOf(ARTIFACT_FILE)).toEqual([null]);
	});
});

const TEMPORARY_REDIRECT = 307;

const redirectTo = (location: string): Response =>
	new Response(null, {
		status: TEMPORARY_REDIRECT,
		headers: { location },
	});

type RecordedRequest = {
	readonly url: string;
	readonly authorization: string | null;
};

function recordingFetcher(answers: Readonly<Record<string, () => Response>>): {
	readonly fetch: SourceFetcher;
	requests(): readonly RecordedRequest[];
} {
	const recorded: RecordedRequest[] = [];
	return {
		fetch: async (url, init) => {
			recorded.push({
				url: url.href,
				authorization: new Headers(init.headers).get("authorization"),
			});
			return answers[url.href]?.() ?? new Response(null, { status: 404 });
		},
		requests: () => [...recorded],
	};
}

const clientOver = (fetch: SourceFetcher): SourcesClient =>
	sourcesClientOf({
		fetch,
		setTimer: timer.setTimer,
		maxArtifactBytes: 1024 * 1024,
	});

describe("redirects", () => {
	test.each([301, 302, 303, 307, 308] as const)(
		"follows up to 5 redirects with status %d and keeps the token within the origin of the source",
		async (status) => {
			source.requireToken("token-of-the-source");
			source.serve("hop-5", ACME_SOURCE);
			for (const hop of [0, 1, 2, 3, 4])
				source.redirect(`hop-${hop}`, source.urlOf(`hop-${hop + 1}`), status);
			const url = source.urlOf("hop-0");

			const fetched = await client.fetchSource(url, {
				origin: url.origin,
				secret: new Secret("token-of-the-source"),
			});

			expect(fetched).toMatchObject({ kind: "fetched" });
		},
	);

	test("reports a source that redirects more than 5 times as not served", async () => {
		source.serve("hop-6", ACME_SOURCE);
		for (const hop of [0, 1, 2, 3, 4, 5])
			source.redirect(`hop-${hop}`, source.urlOf(`hop-${hop + 1}`));
		const url = source.urlOf("hop-0");

		const fetched = await client.fetchSource(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} redirects more than 5 times`,
		});
	});

	test("reports a redirect to another scheme than HTTP or HTTPS as not served", async () => {
		source.redirect(SOURCE_FILE, new URL("file:///etc/passwd"));
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} redirects to file:///etc/passwd, which is not an HTTP or HTTPS URL`,
		});
	});

	test.each([301, 302, 303, 307, 308] as const)(
		"follows up to 5 redirects with status %d for an artifact and keeps the token within the origin",
		async (status) => {
			const bytes = new Uint8Array([1, 2, 3, 4]);
			source.requireToken("token-of-the-source");
			source.serve("hop-5", bytes);
			for (const hop of [0, 1, 2, 3, 4])
				source.redirect(`hop-${hop}`, source.urlOf(`hop-${hop + 1}`), status);
			const url = source.urlOf("hop-0");

			const fetched = await client.fetchArtifact(url, {
				origin: url.origin,
				secret: new Secret("token-of-the-source"),
			});

			expect(fetched).toEqual({ kind: "fetched", bytes });
			expect(source.authorizationsOf("hop-5")).toEqual([
				"Bearer token-of-the-source",
			]);
		},
	);

	test("drops the token permanently when an artifact redirect leaves the origin and later returns", async () => {
		const foreign = startFakeSource();
		try {
			const bytes = new Uint8Array([5, 6, 7]);
			source.serve("back/plugin.tar.gz", bytes);
			foreign.redirect("plugin.tar.gz", source.urlOf("back/plugin.tar.gz"));
			source.redirect("plugin.tar.gz", foreign.urlOf("plugin.tar.gz"));
			const url = source.urlOf("plugin.tar.gz");

			const fetched = await client.fetchArtifact(url, {
				origin: url.origin,
				secret: new Secret("token-of-the-source"),
			});

			expect(fetched).toEqual({ kind: "fetched", bytes });
			expect(foreign.authorizationsOf("plugin.tar.gz")).toEqual([null]);
			expect(source.authorizationsOf("back/plugin.tar.gz")).toEqual([null]);
		} finally {
			await foreign.stop();
		}
	});

	test("reports an artifact that redirects more than 5 times as not served", async () => {
		source.serve("hop-6", new Uint8Array([1]));
		for (const hop of [0, 1, 2, 3, 4, 5])
			source.redirect(`hop-${hop}`, source.urlOf(`hop-${hop + 1}`));
		const url = source.urlOf("hop-0");

		const fetched = await client.fetchArtifact(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} redirects more than 5 times`,
		});
	});

	test("reports an artifact redirect to another scheme than HTTP or HTTPS as not served", async () => {
		source.redirect("plugin.tar.gz", new URL("file:///etc/passwd"));
		const url = source.urlOf("plugin.tar.gz");

		const fetched = await client.fetchArtifact(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} redirects to file:///etc/passwd, which is not an HTTP or HTTPS URL`,
		});
	});

	test.each([
		["source", (url: URL) => client.fetchSource(url, null)],
		["artifact", (url: URL) => client.fetchArtifact(url, null)],
	] as const)(
		"reports a %s redirect to a URL with credentials as not served without following it or revealing the credentials",
		async (_kind, run) => {
			const target = startFakeSource();
			try {
				target.serve("secret-target", ACME_SOURCE);
				const credentialed = target.urlOf("secret-target");
				credentialed.username = "acme";
				credentialed.password = "s3cr3t";
				source.redirect("start", credentialed);

				const fetched = await run(source.urlOf("start"));

				expect(fetched).toEqual({
					kind: "failed",
					reason: "not_served",
					detail: `${source.urlOf("start").href} redirects to a URL with credentials`,
				});
				expect(JSON.stringify(fetched)).not.toContain("s3cr3t");
				expect(target.requestedPaths()).toEqual([]);
			} finally {
				await target.stop();
			}
		},
	);

	test("resolves relative redirect targets served by the fake source and keeps the token within the origin", async () => {
		source.requireToken("token-of-the-source");
		source.serve("c/workbench-source.json", ACME_SOURCE);
		source.redirect("a/workbench-source.json", "../b/workbench-source.json");
		source.redirect("b/workbench-source.json", "/c/workbench-source.json");
		const url = source.urlOf("a/workbench-source.json");

		const fetched = await client.fetchSource(url, {
			origin: url.origin,
			secret: new Secret("token-of-the-source"),
		});

		expect(fetched).toMatchObject({ kind: "fetched" });
		expect(source.authorizationsOf("c/workbench-source.json")).toEqual([
			"Bearer token-of-the-source",
		]);
	});

	test("reports an unparseable Location header as not served", async () => {
		source.redirect(SOURCE_FILE, "http://[::1");
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} redirects to an invalid URL`,
		});
	});

	test.each(
		(
			[
				["source", (url: URL) => client.fetchSource(url, null)],
				["artifact", (url: URL) => client.fetchArtifact(url, null)],
			] as const
		).flatMap(([kind, run]) =>
			(
				[
					[
						"an unparseable HTTP URL with credentials",
						"https://acme:s3cr3t@example.org:99999/secret",
						"redirects to an invalid URL",
					],
					[
						"an unparseable file URL with credentials",
						"file://acme:s3cr3t@localhost/etc/passwd",
						"redirects to an invalid URL",
					],
					[
						"an opaque mailto URL with credentials",
						"mailto:acme:s3cr3t@example.org",
						"redirects to a URL with credentials",
					],
					[
						"an opaque urn URL with credentials",
						"urn:acme:s3cr3t@example.org",
						"redirects to a URL with credentials",
					],
					[
						"an opaque data URL with a payload",
						"data:text/plain,s3cr3t",
						"redirects to data:, which is not an HTTP or HTTPS URL",
					],
				] as const
			).map(([target, location, detailSuffix]) => [
				kind,
				target,
				{ run, location, detailSuffix },
			]),
		),
	)(
		"reports redirect of %s to %s as not served without revealing secrets",
		async (_kind, _target, { run, location, detailSuffix }) => {
			source.redirect("start", location);
			const url = source.urlOf("start");

			const fetched = await run(url);

			expect(fetched).toEqual({
				kind: "failed",
				reason: "not_served",
				detail: `${url.href} ${detailSuffix}`,
			});
			expect(JSON.stringify(fetched)).not.toContain("s3cr3t");
		},
	);

	test("reports a redirect status without a Location header as not served", async () => {
		source.redirectWithoutLocation(SOURCE_FILE, 302);
		const url = source.urlOf(SOURCE_FILE);

		const fetched = await client.fetchSource(url, null);

		expect(fetched).toEqual({
			kind: "failed",
			reason: "not_served",
			detail: `${url.href} answered with status 302`,
		});
	});

	test("enforces maxArtifactBytes on the final target of a redirect", async () => {
		source.serve("oversized.tar.gz", new Uint8Array(1024 * 1024 + 1));
		source.redirect("plugin.tar.gz", source.urlOf("oversized.tar.gz"));

		const fetched = await client.fetchArtifact(
			source.urlOf("plugin.tar.gz"),
			null,
		);

		expect(fetched).toMatchObject({ kind: "failed", reason: "too_large" });
	});

	test("counts the 5 second header timeout across redirects when a redirect target hangs", async () => {
		const releaseFirstHop = Promise.withResolvers<void>();
		const gated = clientOver(async (url, init) => {
			if (url.pathname === "/hop-0") await releaseFirstHop.promise;
			return source.fetch(url, init);
		});
		source.hang("hop-1");
		source.redirect("hop-0", source.urlOf("hop-1"));
		const fetching = gated.fetchArtifact(source.urlOf("hop-0"), null);
		timer.advanceBy(3_000);
		releaseFirstHop.resolve();
		await source.requestReceived("hop-1");
		timer.advanceBy(1_999);
		expect(source.isAbandoned()).toBe(false);

		timer.advanceBy(1);

		expect(source.isAbandoned()).toBe(true);
		expect(await fetching).toMatchObject({
			kind: "failed",
			reason: "timed_out",
		});
	});
});
