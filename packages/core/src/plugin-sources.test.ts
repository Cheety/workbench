import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import {
	type FakeSource,
	type ManualTimer,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { tarball } from "./testing/tarballs.ts";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const SOURCE_FILE = "workbench-source.json";

const MIRROR_FILE = "mirror/workbench-source.json";

const DIGEST = "a".repeat(64);

const INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

function sourceOf(
	publisher: string,
	plugins: readonly Readonly<Record<string, unknown>>[],
): string {
	return JSON.stringify({ format: 1, publisher, plugins, signature: null });
}

function offered(
	id: string,
	version: string,
): Readonly<Record<string, unknown>> {
	return {
		id,
		version,
		artifact: {
			url: `https://example.org/${id}-${version}.tar.gz`,
			sha256: DIGEST,
		},
	};
}

const ACME_SOURCE = sourceOf("acme", [
	{
		...offered("acme/notes", "1.2.0"),
		description: "Notes with a title and a body",
		requires: {},
	},
	{
		...offered("acme/tasks", "0.3.1"),
		requires: { "acme/notes": "^1.2.0" },
		optional: { "acme/tags": "^2.0.0" },
	},
]);

const ACME_SOURCE_LATER = sourceOf("acme", [offered("acme/notes", "1.3.0")]);

const GLOBEX_SOURCE = sourceOf("globex", [offered("globex/chores", "2.0.0")]);

const WORKBENCH_SOURCE = sourceOf("workbench", [
	offered("workbench/reference", "9.9.9"),
]);

const URL_SPELLINGS: readonly (readonly [
	string,
	(normalized: string) => string,
])[] = [
	[
		"with an uppercase scheme",
		(normalized) => normalized.replace("http:", "HTTP:"),
	],
	["with surrounding whitespace", (normalized) => ` ${normalized} `],
];

const STARTED_AT = new Date("2026-11-26T08:00:00.000Z");

const FIRST_NIGHTLY_CHECK = new Date("2026-11-27T04:00:00.000Z");

const SECOND_NIGHTLY_CHECK = new Date("2026-11-28T04:00:00.000Z");

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
	readonly timer: ManualTimer;
	readonly advanceTo: (at: Date) => void;
};

const CHECKED_OPERATIONS = [
	"core.listSources",
	"core.addSource",
	"core.addPrivateSource",
	"core.changeSourceUrl",
	"core.changeSourceToken",
	"core.removeSource",
];

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

async function startInstance(): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const timer = manualTimer();
	let now = STARTED_AT;
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		now: () => now,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: timer.setTimer,
			maxArtifactBytes: 1024 * 1024,
		}),
	});
	stops.push(harness.stop);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return {
		harness: expectingDeclaredErrors(harness, CHECKED_OPERATIONS),
		source,
		timer,
		advanceTo: (at) => {
			now = at;
		},
	};
}

function call(
	harness: OperationHarness,
	actor: Actor,
	operation: string,
	input: unknown,
): Promise<OperationResult> {
	return harness.call({ actor, workspace: null, operation, input });
}

async function succeeded(result: Promise<OperationResult>): Promise<unknown> {
	const settled = await result;
	if (!settled.ok)
		throw new Error(`the call failed with ${settled.failure.code}`);
	return settled.output;
}

async function addSource(
	{ harness, source }: Instance,
	path: string,
): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.addSource", { url: source.urlOf(path).href }),
	);
}

async function listSources(harness: OperationHarness): Promise<unknown> {
	return succeeded(call(harness, ADMIN, "core.listSources", {}));
}

async function auditEntries(harness: OperationHarness): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 10,
			cursor: null,
		}),
	);
}

async function installFromSource(
	harness: OperationHarness,
	publisher: string,
	name: string,
): Promise<void> {
	const [row] = await harness.sql`
		SELECT id FROM core.plugin_sources WHERE publisher = ${publisher}`;
	const { id } = z.object({ id: z.string() }).parse(row);
	await harness.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, source_id, active, artifact, installed_at)
		VALUES (${publisher}, ${name}, '1.2.0', ${DIGEST}, 'added', ${id}, true, ${tarball([{ path: "artifact.json", content: "{}" }])}, ${INSTALLED_AT})`;
}

describe("adding a source", () => {
	test("lists the plugins it offers with publisher, name, version, description, digest and the plugins they require or use when present", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);

		const sources = await listSources(instance.harness);

		expect(sources).toEqual({
			sources: [
				{
					publisher: "acme",
					url: instance.source.urlOf(SOURCE_FILE).href,
					hasToken: false,
					plugins: [
						{
							plugin: "acme/notes",
							publisher: "acme",
							name: "notes",
							version: "1.2.0",
							description: "Notes with a title and a body",
							requires: {},
							optional: {},
							digest: DIGEST,
						},
						{
							plugin: "acme/tasks",
							publisher: "acme",
							name: "tasks",
							version: "0.3.1",
							description: null,
							requires: { "acme/notes": "^1.2.0" },
							optional: { "acme/tags": "^2.0.0" },
							digest: DIGEST,
						},
					],
				},
			],
		});
	});

	test("lists no digest for a plugin whose source was last fetched before the instance kept digests", async () => {
		const instance = await startInstance();
		await instance.harness.sql`
			INSERT INTO core.plugin_sources (id, publisher, url, offered, fetched_at, added_at)
			VALUES (${crypto.randomUUID()}, 'acme', 'https://example.org/source.json',
				${JSON.stringify([{ id: "acme/notes", version: "1.2.0", description: null, requires: {} }])}::text::jsonb,
				${INSTALLED_AT}, ${INSTALLED_AT})`;

		const sources = await listSources(instance.harness);

		expect(sources).toMatchObject({
			sources: [{ plugins: [{ plugin: "acme/notes", digest: null }] }],
		});
	});

	test("lists no optional plugins for a plugin whose source was last fetched before the instance kept them", async () => {
		const instance = await startInstance();
		await instance.harness.sql`
			INSERT INTO core.plugin_sources (id, publisher, url, offered, fetched_at, added_at)
			VALUES (${crypto.randomUUID()}, 'acme', 'https://example.org/source.json',
				${JSON.stringify([{ id: "acme/notes", version: "1.2.0", description: null, requires: {}, sha256: DIGEST }])}::text::jsonb,
				${INSTALLED_AT}, ${INSTALLED_AT})`;

		const sources = await listSources(instance.harness);

		expect(sources).toMatchObject({
			sources: [{ plugins: [{ plugin: "acme/notes", optional: {} }] }],
		});
	});

	test("lists the sources of all publishers by publisher", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, GLOBEX_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);
		await addSource(instance, MIRROR_FILE);

		const sources = await listSources(instance.harness);

		expect(sources).toMatchObject({
			sources: [{ publisher: "acme" }, { publisher: "globex" }],
		});
	});

	test("answers with the publisher and URL of the source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);

		const added = await addSource(instance, SOURCE_FILE);

		expect(added).toEqual({
			publisher: "acme",
			url: instance.source.urlOf(SOURCE_FILE).href,
		});
	});

	test("records an audit entry naming the publisher and URL of the source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);

		const entries = await auditEntries(instance.harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation: "core.addSource",
					actor: ADMIN,
					result: "succeeded",
					source: {
						publisher: "acme",
						url: instance.source.urlOf(SOURCE_FILE).href,
					},
				},
			],
		});
	});

	test("rejects a publisher that already has a source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(MIRROR_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "conflict", code: "core.source_publisher_taken" },
		});
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ url: instance.source.urlOf(SOURCE_FILE).href }],
		});
	});

	test("rejects a publisher of an installed built-in plugin and names it in the detail", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await instance.harness.sql`
			INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
			VALUES ('acme', 'notes', '1.0.0', ${DIGEST}, 'built_in', true, ${tarball([{ path: "artifact.json", content: "{}" }])}, ${INSTALLED_AT})`;

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "conflict",
				code: "core.source_publisher_taken",
				detail: expect.stringContaining("built-in plugin"),
			},
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects the publisher workbench, which the instance reserves for its built-in plugins", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, WORKBENCH_SOURCE);

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_publisher_reserved" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a source that serves a server error", async () => {
		const instance = await startInstance();
		instance.source.answerWithServerError(SOURCE_FILE);

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_server_error" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a source whose workbench-source.json is too large", async () => {
		const instance = await startInstance();
		instance.source.serveEndlessly(SOURCE_FILE);

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_too_large" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a source that does not answer in time", async () => {
		const instance = await startInstance();
		instance.source.hang(SOURCE_FILE);
		const result = call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});
		await instance.source.requestReceived(SOURCE_FILE);

		instance.timer.expire();

		expect(await result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_timed_out" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a URL the source does not serve", async () => {
		const instance = await startInstance();

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_not_served" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a workbench-source.json that is not JSON", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, "<html>not a source</html>");

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_invalid" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a source that offers a version that is not SemVer", async () => {
		const instance = await startInstance();
		instance.source.serve(
			SOURCE_FILE,
			sourceOf("acme", [
				offered("acme/notes", "1.2.0"),
				offered("acme/notes", "nightly"),
			]),
		);

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_invalid" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a source that cannot be reached", async () => {
		const instance = await startInstance();
		const gone = startFakeSource();
		const url = gone.urlOf(SOURCE_FILE).href;
		await gone.stop();

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_unreachable" },
		});
		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("rejects a URL with credentials without fetching it", async () => {
		const instance = await startInstance();
		const url = instance.source.urlOf(SOURCE_FILE);
		url.username = "acme";
		url.password = "secret";

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: url.href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(instance.source.requestedPaths()).toEqual([]);
	});

	test("times out after 5 s while the source sends no headers", async () => {
		const instance = await startInstance();
		instance.source.hang(SOURCE_FILE);
		const result = call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});
		await instance.source.requestReceived(SOURCE_FILE);
		instance.timer.advanceBy(4_999);
		expect(instance.source.isAbandoned()).toBe(false);

		instance.timer.advanceBy(1);

		expect(await result).toMatchObject({
			ok: false,
			failure: { code: "core.source_timed_out" },
		});
	});

	test("times out after 15 s in total while the body stalls after the headers", async () => {
		const instance = await startInstance();
		instance.source.stallAfterHeaders(SOURCE_FILE);
		const result = call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		});
		await instance.source.answered();
		instance.timer.advanceBy(14_999);
		expect(instance.source.isAbandoned()).toBe(false);

		instance.timer.advanceBy(1);

		expect(await result).toMatchObject({
			ok: false,
			failure: { code: "core.source_timed_out" },
		});
	});

	test("rejects a URL that is neither HTTP nor HTTPS without fetching it", async () => {
		const instance = await startInstance();

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url: "file:///etc/passwd",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(instance.timer.delaysMs).toEqual([]);
	});

	test("rejects a URL whose normalized form is longer than 2048 characters without fetching it", async () => {
		const instance = await startInstance();
		const url = `${instance.source.urlOf("").href}${"é".repeat(400)}`;

		const result = await call(instance.harness, ADMIN, "core.addSource", {
			url,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(instance.source.requestedPaths()).toEqual([]);
	});
});

describe.each(URL_SPELLINGS)("a source URL %s", (_spelling, spell) => {
	test("is added and listed in its normalized form", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		const normalized = instance.source.urlOf(SOURCE_FILE).href;

		const added = await succeeded(
			call(instance.harness, ADMIN, "core.addSource", {
				url: spell(normalized),
			}),
		);

		expect(added).toEqual({ publisher: "acme", url: normalized });
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ publisher: "acme", url: normalized }],
		});
	});

	test("becomes the URL of a source in its normalized form", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await addSource(instance, SOURCE_FILE);
		const normalized = instance.source.urlOf(MIRROR_FILE).href;

		const changed = await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: spell(normalized),
			}),
		);

		expect(changed).toEqual({ publisher: "acme", url: normalized });
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ publisher: "acme", url: normalized }],
		});
	});
});

describe("changing the URL of a source", () => {
	test("lists the plugins the source offers at the new URL", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await addSource(instance, SOURCE_FILE);

		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: instance.source.urlOf(MIRROR_FILE).href,
			}),
		);

		expect(await listSources(instance.harness)).toMatchObject({
			sources: [
				{
					publisher: "acme",
					url: instance.source.urlOf(MIRROR_FILE).href,
					plugins: [{ plugin: "acme/notes", version: "1.3.0" }],
				},
			],
		});
	});

	test("records an audit entry naming the publisher and the new URL", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await addSource(instance, SOURCE_FILE);
		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: instance.source.urlOf(MIRROR_FILE).href,
			}),
		);

		const entries = await auditEntries(instance.harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation: "core.changeSourceUrl",
					result: "succeeded",
					source: {
						publisher: "acme",
						url: instance.source.urlOf(MIRROR_FILE).href,
					},
				},
				{ operation: "core.addSource" },
			],
		});
	});

	test("rejects a URL whose source names another publisher and keeps the old one", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, GLOBEX_SOURCE);
		await addSource(instance, SOURCE_FILE);

		const result = await call(instance.harness, ADMIN, "core.changeSourceUrl", {
			publisher: "acme",
			url: instance.source.urlOf(MIRROR_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "conflict", code: "core.source_publisher_changed" },
		});
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ url: instance.source.urlOf(SOURCE_FILE).href }],
		});
	});

	test("rejects a URL that answers with a server error and keeps the old one", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.answerWithServerError(MIRROR_FILE);
		await addSource(instance, SOURCE_FILE);

		const result = await call(instance.harness, ADMIN, "core.changeSourceUrl", {
			publisher: "acme",
			url: instance.source.urlOf(MIRROR_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.source_server_error" },
		});
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ url: instance.source.urlOf(SOURCE_FILE).href }],
		});
	});

	test("fails for a publisher without a source, without fetching", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);

		const result = await call(instance.harness, ADMIN, "core.changeSourceUrl", {
			publisher: "acme",
			url: instance.source.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.source_not_found" },
		});
		expect(instance.source.requestedPaths()).toEqual([]);
	});
});

describe("removing a source", () => {
	test("no longer lists the source and its plugins", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);

		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		expect(await listSources(instance.harness)).toEqual({ sources: [] });
	});

	test("keeps the plugins installed from it, marked as receiving no more updates", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);
		await installFromSource(instance.harness, "acme", "notes");

		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
			),
		).toMatchObject({
			plugins: [{ plugin: "acme/notes", hasNoMoreUpdates: true }],
		});
	});

	test("leaves the plugins of a source that is still there receiving updates", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);
		await installFromSource(instance.harness, "acme", "notes");

		const installed = await succeeded(
			call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(installed).toMatchObject({
			plugins: [{ plugin: "acme/notes", hasNoMoreUpdates: false }],
		});
	});

	test("lets the plugins installed from it receive updates again once the publisher's source is added again", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await addSource(instance, SOURCE_FILE);
		await installFromSource(instance.harness, "acme", "notes");
		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		await addSource(instance, MIRROR_FILE);

		expect(
			await succeeded(
				call(instance.harness, ADMIN, "core.listInstalledPlugins", {}),
			),
		).toMatchObject({
			plugins: [{ plugin: "acme/notes", hasNoMoreUpdates: false }],
		});
	});

	test("records an audit entry naming the publisher and URL of the removed source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);
		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		const entries = await auditEntries(instance.harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation: "core.removeSource",
					result: "succeeded",
					source: {
						publisher: "acme",
						url: instance.source.urlOf(SOURCE_FILE).href,
					},
				},
				{ operation: "core.addSource" },
			],
		});
	});

	test("fails for a publisher without a source", async () => {
		const instance = await startInstance();

		const result = await call(instance.harness, ADMIN, "core.removeSource", {
			publisher: "acme",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "not_found", code: "core.source_not_found" },
		});
	});
});

describe.each([
	[
		"core.addSource",
		(instance: Instance) => ({ url: instance.source.urlOf(MIRROR_FILE).href }),
	],
	[
		"core.changeSourceUrl",
		(instance: Instance) => ({
			publisher: "globex",
			url: instance.source.urlOf(MIRROR_FILE).href,
		}),
	],
])("%s", (operation, inputOf) => {
	test("holds no transaction open while it fetches the source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, GLOBEX_SOURCE);
		await addSource(instance, SOURCE_FILE);
		instance.source.hang(MIRROR_FILE);
		const fetching = instance.timer.set();
		const result = call(instance.harness, ADMIN, operation, inputOf(instance));
		await fetching;

		const [open] = await instance.harness.sql`
			SELECT count(*)::int AS count FROM pg_stat_activity
			WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;

		instance.timer.expire();
		await result;
		expect(open).toEqual({ count: 0 });
	});
});

describe.each([
	[
		"core.addSource",
		(instance: Instance) => ({ url: instance.source.urlOf(MIRROR_FILE).href }),
	],
	[
		"core.changeSourceUrl",
		(instance: Instance) => ({
			publisher: "acme",
			url: instance.source.urlOf(MIRROR_FILE).href,
		}),
	],
	[
		"core.changeSourceToken",
		() => ({ publisher: "acme", token: "token-of-alice" }),
	],
	["core.removeSource", () => ({ publisher: "acme" })],
	["core.listSources", () => ({})],
])("%s", (operation, inputOf) => {
	test("is denied to an actor who is not an instance admin, without fetching or changing a source", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await addSource(instance, SOURCE_FILE);

		const result = await call(
			instance.harness,
			ALICE,
			operation,
			inputOf(instance),
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(instance.source.requestedPaths()).toEqual([SOURCE_FILE]);
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [
				{
					url: instance.source.urlOf(SOURCE_FILE).href,
					plugins: [{ version: "1.2.0" }, { version: "0.3.1" }],
				},
			],
		});
		expect(await auditEntries(instance.harness)).toMatchObject({
			entries: [
				{ operation, actor: ALICE, result: "denied" },
				{ operation: "core.addSource" },
			],
		});
	});
});

describe("a private source", () => {
	const TOKEN = "s3cr3t-token-of-acme";

	async function addPrivateSource(
		{ harness, source }: Instance,
		token: string,
	): Promise<OperationResult> {
		return call(harness, ADMIN, "core.addPrivateSource", {
			url: source.urlOf(SOURCE_FILE).href,
			token,
		});
	}

	async function storedSecrets(harness: OperationHarness): Promise<unknown> {
		return harness.sql`
			SELECT scope, name, ciphertext FROM core.secrets ORDER BY name`;
	}

	async function makeTokenUnopenable(harness: OperationHarness): Promise<void> {
		await harness.sql`
			UPDATE core.secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 255)
			WHERE scope = 'instance' AND name = 'core.source.acme'`;
	}

	test("is added with its token and lists the plugins it offers", async () => {
		const instance = await startInstance();
		instance.source.requireToken(TOKEN);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await succeeded(addPrivateSource(instance, TOKEN));

		const sources = await listSources(instance.harness);

		expect(sources).toMatchObject({
			sources: [
				{
					publisher: "acme",
					hasToken: true,
					plugins: [{ plugin: "acme/notes" }, { plugin: "acme/tasks" }],
				},
			],
		});
	});

	test.each([
		["core.addSource", { url: "" }],
		["core.addPrivateSource", { url: "", token: "wrong-token" }],
	])(
		"is not added by %s without its token, nor is any secret kept",
		async (operation, input) => {
			const instance = await startInstance();
			instance.source.requireToken(TOKEN);
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);

			const result = await call(instance.harness, ADMIN, operation, {
				...input,
				url: instance.source.urlOf(SOURCE_FILE).href,
			});

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "core.source_not_served" },
			});
			expect(await listSources(instance.harness)).toEqual({ sources: [] });
			expect(await storedSecrets(instance.harness)).toEqual([]);
		},
	);

	test("keeps its token encrypted as a secret of the instance", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await succeeded(addPrivateSource(instance, TOKEN));

		const secrets = z
			.array(
				z.object({
					scope: z.string(),
					name: z.string(),
					ciphertext: z.instanceof(Uint8Array),
				}),
			)
			.parse(await storedSecrets(instance.harness));

		expect(secrets.map(({ scope, name }) => ({ scope, name }))).toEqual([
			{ scope: "instance", name: "core.source.acme" },
		]);
		expect(new TextDecoder().decode(secrets[0]?.ciphertext)).not.toContain(
			TOKEN,
		);
	});

	test("is checked for updates with its token", async () => {
		const instance = await startInstance();
		instance.source.requireToken(TOKEN);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await succeeded(addPrivateSource(instance, TOKEN));
		instance.source.serve(SOURCE_FILE, ACME_SOURCE_LATER);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toMatchObject({
			sources: [{ publisher: "acme", failure: null }],
		});
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ plugins: [{ plugin: "acme/notes", version: "1.3.0" }] }],
		});
	});

	test("moves to a URL on another origin without sending its token there", async () => {
		const instance = await startInstance();
		const elsewhere = startFakeSource();
		stops.push(elsewhere.stop);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		elsewhere.serve(SOURCE_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));

		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: elsewhere.urlOf(SOURCE_FILE).href,
			}),
		);

		expect(elsewhere.authorizationsOf(SOURCE_FILE)).toEqual([null]);
	});

	test("drops and deletes its token when it moves to another origin", async () => {
		const instance = await startInstance();
		const elsewhere = startFakeSource();
		stops.push(elsewhere.stop);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		elsewhere.serve(SOURCE_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));

		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: elsewhere.urlOf(SOURCE_FILE).href,
			}),
		);

		expect(await listSources(instance.harness)).toMatchObject({
			sources: [
				{
					url: elsewhere.urlOf(SOURCE_FILE).href,
					hasToken: false,
					plugins: [{ plugin: "acme/notes", version: "1.3.0" }],
				},
			],
		});
		expect(await storedSecrets(instance.harness)).toEqual([]);
	});

	test("keeps its token and sends it when it moves within its origin", async () => {
		const instance = await startInstance();
		instance.source.requireToken(TOKEN);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));

		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: instance.source.urlOf(MIRROR_FILE).href,
			}),
		);

		expect(instance.source.authorizationsOf(MIRROR_FILE)).toEqual([
			`Bearer ${TOKEN}`,
		]);
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [
				{
					url: instance.source.urlOf(MIRROR_FILE).href,
					hasToken: true,
					plugins: [{ plugin: "acme/notes", version: "1.3.0" }],
				},
			],
		});
		expect(await storedSecrets(instance.harness)).toEqual([
			expect.objectContaining({ scope: "instance", name: "core.source.acme" }),
		]);
	});

	test("is not moved within its origin, without a request, when its token cannot be opened", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		instance.source.serve(MIRROR_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));
		await makeTokenUnopenable(instance.harness);

		const result = await call(instance.harness, ADMIN, "core.changeSourceUrl", {
			publisher: "acme",
			url: instance.source.urlOf(MIRROR_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.source_not_served",
				detail: `the token of the source at ${instance.source.urlOf(SOURCE_FILE).href} cannot be opened with the SECRETS_KEY of the instance`,
			},
		});
		expect(instance.source.requestedPaths()).not.toContain(MIRROR_FILE);
	});

	test("moves to another origin and deletes its token when the token cannot be opened", async () => {
		const instance = await startInstance();
		const elsewhere = startFakeSource();
		stops.push(elsewhere.stop);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		elsewhere.serve(SOURCE_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));
		await makeTokenUnopenable(instance.harness);

		await succeeded(
			call(instance.harness, ADMIN, "core.changeSourceUrl", {
				publisher: "acme",
				url: elsewhere.urlOf(SOURCE_FILE).href,
			}),
		);

		expect(await listSources(instance.harness)).toMatchObject({
			sources: [{ url: elsewhere.urlOf(SOURCE_FILE).href, hasToken: false }],
		});
		expect(await storedSecrets(instance.harness)).toEqual([]);
	});

	test("keeps its URL and token when the source on another origin requires a token", async () => {
		const instance = await startInstance();
		const elsewhere = startFakeSource();
		stops.push(elsewhere.stop);
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		elsewhere.requireToken(TOKEN);
		elsewhere.serve(SOURCE_FILE, ACME_SOURCE_LATER);
		await succeeded(addPrivateSource(instance, TOKEN));

		const result = await call(instance.harness, ADMIN, "core.changeSourceUrl", {
			publisher: "acme",
			url: elsewhere.urlOf(SOURCE_FILE).href,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.source_not_served" },
		});
		expect(await listSources(instance.harness)).toMatchObject({
			sources: [
				{
					url: instance.source.urlOf(SOURCE_FILE).href,
					hasToken: true,
				},
			],
		});
		expect(await storedSecrets(instance.harness)).toEqual([
			expect.objectContaining({ scope: "instance", name: "core.source.acme" }),
		]);
	});

	test("takes its token along when it is removed", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await succeeded(addPrivateSource(instance, TOKEN));

		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		expect(await storedSecrets(instance.harness)).toEqual([]);
	});

	test("is listed without a token when it is public", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);
		await addSource(instance, SOURCE_FILE);

		const sources = await listSources(instance.harness);

		expect(sources).toMatchObject({ sources: [{ hasToken: false }] });
	});

	test("rejects a token with other characters than visible ASCII, without naming it", async () => {
		const instance = await startInstance();
		instance.source.serve(SOURCE_FILE, ACME_SOURCE);

		const result = await addPrivateSource(
			instance,
			`${TOKEN}\r\nX-Injected: 1`,
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(JSON.stringify(result)).not.toContain(TOKEN);
	});

	describe("changing its token", () => {
		const NEW_TOKEN = "n3w-token-of-acme";

		async function changeSourceToken(
			harness: OperationHarness,
			actor: Actor,
			token: string,
		): Promise<OperationResult> {
			return call(harness, actor, "core.changeSourceToken", {
				publisher: "acme",
				token,
			});
		}

		async function fillInstanceSecrets(
			harness: OperationHarness,
		): Promise<void> {
			await harness.sql`
				INSERT INTO core.secrets (id, scope, name, nonce, ciphertext, created_at, updated_at)
				SELECT gen_random_uuid(), 'instance', 'filler-' || index, decode(repeat('00', 12), 'hex'),
					decode(repeat('00', 17), 'hex'), ${STARTED_AT}, ${STARTED_AT}
				FROM generate_series(1, 100) AS index`;
		}

		test("sends the new token from then on and keeps a single secret", async () => {
			const instance = await startInstance();
			instance.source.requireToken(TOKEN);
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));
			instance.source.requireToken(NEW_TOKEN);
			await succeeded(changeSourceToken(instance.harness, ADMIN, NEW_TOKEN));

			const checked = await succeeded(
				call(instance.harness, ADMIN, "core.checkForUpdates", {}),
			);

			expect(checked).toMatchObject({
				sources: [{ publisher: "acme", failure: null }],
			});
			expect(instance.source.authorizationsOf(SOURCE_FILE).at(-1)).toBe(
				`Bearer ${NEW_TOKEN}`,
			);
			expect(await storedSecrets(instance.harness)).toEqual([
				expect.objectContaining({
					scope: "instance",
					name: "core.source.acme",
				}),
			]);
		});

		test("answers with the publisher and URL of the source", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));

			const changed = await succeeded(
				changeSourceToken(instance.harness, ADMIN, NEW_TOKEN),
			);

			expect(changed).toEqual({
				publisher: "acme",
				url: instance.source.urlOf(SOURCE_FILE).href,
			});
		});

		test("lists the plugins the source offers with the new token", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));
			instance.source.serve(SOURCE_FILE, ACME_SOURCE_LATER);

			await succeeded(changeSourceToken(instance.harness, ADMIN, NEW_TOKEN));

			expect(await listSources(instance.harness)).toMatchObject({
				sources: [{ plugins: [{ plugin: "acme/notes", version: "1.3.0" }] }],
			});
		});

		test("keeps and still sends the old token when the source rejects the new one", async () => {
			const instance = await startInstance();
			instance.source.requireToken(TOKEN);
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));

			const result = await changeSourceToken(
				instance.harness,
				ADMIN,
				NEW_TOKEN,
			);
			const checked = await succeeded(
				call(instance.harness, ADMIN, "core.checkForUpdates", {}),
			);

			expect(result).toMatchObject({
				ok: false,
				failure: { kind: "rejected", code: "core.source_not_served" },
			});
			expect(checked).toMatchObject({
				sources: [{ publisher: "acme", failure: null }],
			});
			expect(instance.source.authorizationsOf(SOURCE_FILE).at(-1)).toBe(
				`Bearer ${TOKEN}`,
			);
		});

		test("turns a public source into a private one", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await addSource(instance, SOURCE_FILE);
			instance.source.requireToken(NEW_TOKEN);

			await succeeded(changeSourceToken(instance.harness, ADMIN, NEW_TOKEN));

			expect(await listSources(instance.harness)).toMatchObject({
				sources: [{ publisher: "acme", hasToken: true }],
			});
			expect(await storedSecrets(instance.harness)).toEqual([
				expect.objectContaining({
					scope: "instance",
					name: "core.source.acme",
				}),
			]);
		});

		test("replaces a token that cannot be opened", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));
			await makeTokenUnopenable(instance.harness);
			instance.source.requireToken(NEW_TOKEN);

			await succeeded(changeSourceToken(instance.harness, ADMIN, NEW_TOKEN));

			expect(
				await succeeded(
					call(instance.harness, ADMIN, "core.checkForUpdates", {}),
				),
			).toMatchObject({ sources: [{ publisher: "acme", failure: null }] });
		});

		test("fails for a publisher without a source, without fetching", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);

			const result = await changeSourceToken(
				instance.harness,
				ADMIN,
				NEW_TOKEN,
			);

			expect(result).toMatchObject({
				ok: false,
				failure: { kind: "not_found", code: "core.source_not_found" },
			});
			expect(instance.source.requestedPaths()).toEqual([]);
		});

		test("rejects a source that now names another publisher and keeps the old token", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));
			instance.source.serve(SOURCE_FILE, GLOBEX_SOURCE);
			const before = await storedSecrets(instance.harness);

			const result = await changeSourceToken(
				instance.harness,
				ADMIN,
				NEW_TOKEN,
			);

			expect(result).toMatchObject({
				ok: false,
				failure: { kind: "conflict", code: "core.source_publisher_changed" },
			});
			expect(await storedSecrets(instance.harness)).toEqual(before);
			expect(await listSources(instance.harness)).toMatchObject({
				sources: [
					{
						publisher: "acme",
						plugins: [{ plugin: "acme/notes" }, { plugin: "acme/tasks" }],
					},
				],
			});
		});

		test("does not bind the new token to a URL that changed while the source was fetched", async () => {
			const instance = await startInstance();
			const elsewhere = startFakeSource();
			stops.push(elsewhere.stop);
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			elsewhere.serve(SOURCE_FILE, ACME_SOURCE_LATER);
			await succeeded(addPrivateSource(instance, TOKEN));
			instance.source.serveAfter(
				SOURCE_FILE,
				new TextEncoder().encode(ACME_SOURCE),
				async () => {
					await succeeded(
						call(instance.harness, ADMIN, "core.changeSourceUrl", {
							publisher: "acme",
							url: elsewhere.urlOf(SOURCE_FILE).href,
						}),
					);
				},
			);

			const result = await changeSourceToken(
				instance.harness,
				ADMIN,
				NEW_TOKEN,
			);

			expect(result).toMatchObject({
				ok: false,
				failure: {
					kind: "conflict",
					code: "core.source_url_changed",
					detail: `the source of the publisher "acme" moved from ${instance.source.urlOf(SOURCE_FILE).href} to ${elsewhere.urlOf(SOURCE_FILE).href} while it was fetched; change its token again`,
				},
			});
			expect(await listSources(instance.harness)).toMatchObject({
				sources: [
					{
						url: elsewhere.urlOf(SOURCE_FILE).href,
						hasToken: false,
						plugins: [{ plugin: "acme/notes", version: "1.3.0" }],
					},
				],
			});
			expect(await storedSecrets(instance.harness)).toEqual([]);
		});

		test("is rejected when the instance keeps as many secrets as it may and the source had no token", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await addSource(instance, SOURCE_FILE);
			await fillInstanceSecrets(instance.harness);

			const result = await changeSourceToken(
				instance.harness,
				ADMIN,
				NEW_TOKEN,
			);

			expect(result).toMatchObject({
				ok: false,
				failure: { kind: "rejected", code: "core.too_many_secrets" },
			});
			expect(await listSources(instance.harness)).toMatchObject({
				sources: [{ hasToken: false }],
			});
		});

		test("records an audit entry naming the publisher and URL of the source", async () => {
			const instance = await startInstance();
			instance.source.serve(SOURCE_FILE, ACME_SOURCE);
			await succeeded(addPrivateSource(instance, TOKEN));
			await succeeded(changeSourceToken(instance.harness, ADMIN, NEW_TOKEN));

			const entries = await auditEntries(instance.harness);

			expect(entries).toMatchObject({
				entries: [
					{
						operation: "core.changeSourceToken",
						result: "succeeded",
						source: {
							publisher: "acme",
							url: instance.source.urlOf(SOURCE_FILE).href,
						},
					},
					{ operation: "core.addPrivateSource" },
				],
			});
		});
	});

	test("never shows its token in a log entry, an audit entry or an error message", async () => {
		const instance = await startInstance();
		const { harness, source } = instance;
		const foreign = startFakeSource();
		stops.push(foreign.stop);
		const elsewhere = startFakeSource();
		stops.push(elsewhere.stop);
		const wrongToken = "wrong-token-of-acme";
		const malformedToken = "malformed-token-of-acme";
		const newToken = "new-token-of-acme";
		const answers: OperationResult[] = [];
		const attempt = async (operation: string, input: unknown) => {
			answers.push(await call(harness, ADMIN, operation, input));
		};
		const offering = (version: string) =>
			sourceOf("acme", [
				{
					id: "acme/notes",
					version,
					artifact: {
						url: source.urlOf(`acme-notes-${version}.tar.gz`).href,
						sha256: DIGEST,
					},
				},
			]);
		const confirmed = (version: string) => ({
			plugin: "acme/notes",
			version,
			digest: DIGEST,
			isFullAccessAcknowledged: true,
		});
		source.requireToken(TOKEN);
		source.serve(SOURCE_FILE, offering("1.2.0"));
		source.serve(MIRROR_FILE, GLOBEX_SOURCE);
		foreign.requireToken(TOKEN);
		foreign.serve(MIRROR_FILE, offering("1.2.0"));
		elsewhere.serve(SOURCE_FILE, offering("1.3.0"));
		await attempt("core.addPrivateSource", {
			url: source.urlOf(SOURCE_FILE).href,
			token: wrongToken,
		});
		await attempt("core.addPrivateSource", {
			url: source.urlOf("missing.json").href,
			token: TOKEN,
		});
		await attempt("core.addPrivateSource", {
			url: "not a url",
			token: TOKEN,
		});
		await attempt("core.addPrivateSource", {
			url: source.urlOf(SOURCE_FILE).href,
			token: `${malformedToken}\r\nX-Injected: 1`,
		});
		await attempt("core.addPrivateSource", {
			url: source.urlOf(SOURCE_FILE).href,
			token: TOKEN,
		});
		await attempt("core.addPrivateSource", {
			url: source.urlOf(SOURCE_FILE).href,
			token: TOKEN,
		});
		await attempt("core.changeSourceUrl", {
			publisher: "acme",
			url: source.urlOf("missing.json").href,
		});
		await attempt("core.changeSourceUrl", {
			publisher: "acme",
			url: source.urlOf(MIRROR_FILE).href,
		});
		await attempt("core.changeSourceUrl", {
			publisher: "acme",
			url: foreign.urlOf(MIRROR_FILE).href,
		});
		await attempt("core.installPlugin", confirmed("1.2.0"));
		await installFromSource(harness, "acme", "notes");
		source.serve(SOURCE_FILE, offering("1.3.0"));
		source.answerWithServerError("acme-notes-1.3.0.tar.gz");
		await attempt("core.updatePlugin", confirmed("1.3.0"));
		await harness.runJobs();
		source.redirect(SOURCE_FILE, foreign.urlOf(SOURCE_FILE));
		await attempt("core.checkForUpdates", {});
		instance.advanceTo(FIRST_NIGHTLY_CHECK);
		await harness.runJobs();
		source.answerWithServerError(SOURCE_FILE);
		await attempt("core.checkForUpdates", {});
		instance.advanceTo(SECOND_NIGHTLY_CHECK);
		await harness.runJobs();
		source.serve(SOURCE_FILE, offering("1.3.0"));
		source.requireToken(newToken);
		await attempt("core.changeSourceToken", {
			publisher: "acme",
			token: wrongToken,
		});
		await attempt("core.changeSourceToken", {
			publisher: "acme",
			token: newToken,
		});
		await attempt("core.changeSourceUrl", {
			publisher: "acme",
			url: elsewhere.urlOf(SOURCE_FILE).href,
		});
		await attempt("core.removeSource", { publisher: "acme" });

		const shown = JSON.stringify({
			logEntries: harness.logEntries,
			audit:
				await harness.sql`SELECT to_jsonb(audit_entries) AS entry FROM core.audit_entries`,
			answers,
		});

		expect(
			answers.map((answer) => (answer.ok ? "succeeded" : answer.failure.code)),
		).toEqual([
			"core.source_not_served",
			"core.source_not_served",
			"invalid_input",
			"invalid_input",
			"succeeded",
			"core.source_publisher_taken",
			"core.source_not_served",
			"core.source_publisher_changed",
			"core.source_not_served",
			"core.artifact_not_served",
			"core.artifact_server_error",
			"succeeded",
			"succeeded",
			"core.source_not_served",
			"succeeded",
			"succeeded",
			"succeeded",
		]);
		expect(
			harness.logEntries
				.filter((entry) => entry.message === "source not checked")
				.map(({ publisher, code }) => ({ publisher, code })),
		).toEqual([
			{ publisher: "acme", code: "core.source_not_served" },
			{ publisher: "acme", code: "core.source_server_error" },
		]);
		expect(
			[TOKEN, wrongToken, malformedToken, newToken].filter((token) =>
				shown.includes(token),
			),
		).toEqual([]);
	});
});
