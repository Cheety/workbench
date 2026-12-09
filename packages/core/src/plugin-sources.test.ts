import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { z } from "zod";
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

const ADMIN: Actor = { kind: "service_account", id: "admin" };

const ALICE: Actor = {
	kind: "user",
	id: "00000000-0000-4000-9000-00000000a11c",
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

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
	readonly timer: ManualTimer;
};

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

async function startInstance(): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const timer = manualTimer();
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: timer.setTimer,
			maxArtifactBytes: 1024 * 1024,
		}),
	});
	stops.push(harness.stop);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return { harness, source, timer };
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
