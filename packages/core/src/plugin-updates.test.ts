import { afterEach, describe, expect, test } from "bun:test";
import type { Actor } from "@workbench/sdk";
import { actorId } from "@workbench/sdk";
import { z } from "zod";
import { MAX_ARTIFACT_ARCHIVE_BYTES } from "./artifact-archive.ts";
import type { ArtifactDescription } from "./artifact-format.ts";
import { Secret } from "./config.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { checkForUpdatesJob } from "./plugin-updates.ts";
import { withMigrationLock } from "./schema-migrations.ts";
import type { SourceFetch, SourcesClient } from "./sources-client.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import { listenForActivePluginsChange } from "./testing/installed-plugins.ts";
import {
	type FakeSource,
	manualTimer,
	type OperationHarness,
	type OperationResult,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
import { gzippedZeros, tarball } from "./testing/tarballs.ts";

const WORKBENCH_VERSION = "2.4.0";

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const MAX_ARTIFACT_BYTES = 64 * 1024;

const SOURCE_FILE = "workbench-source.json";

const GALLERY = "acme/gallery";

const MAPS = "acme/maps";

const NOTES = "acme/notes";

const INSTALLED_AT = new Date("2026-12-01T08:00:00.000Z");

const ATTEMPT_TIMEOUT_MS = 10_000;

type Offer = {
	readonly id: string;
	readonly version: string;
	readonly requires?: Readonly<Record<string, string>>;
	readonly bytes: Uint8Array;
	readonly sha256?: string;
};

type Instance = {
	readonly harness: OperationHarness;
	readonly source: FakeSource;
	readonly advanceTo: (at: Date) => void;
};

const CHECKED_OPERATIONS = ["core.checkForUpdates", "core.updatePlugin"];

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) await stop();
});

function artifactOf(
	plugin: string,
	version: string,
	declared: Pick<ArtifactDescription, "requires" | "workbench"> = {},
): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version,
		essential: false,
		...declared,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{
			path: "server/plugin.js",
			content: `export default { manifest: { name: "${plugin}" } };\n`,
		},
	]);
}

async function startInstance(
	maxArtifactBytes = MAX_ARTIFACT_BYTES,
): Promise<Instance> {
	const source = startFakeSource();
	stops.push(source.stop);
	const timer = manualTimer();
	let now = INSTALLED_AT;
	const harness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 2,
		workbenchVersion: WORKBENCH_VERSION,
		now: () => now,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: timer.setTimer,
			maxArtifactBytes,
		}),
	});
	stops.push(harness.stop);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	return {
		harness: expectingDeclaredErrors(harness, CHECKED_OPERATIONS),
		source,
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
		throw new Error(
			`the call failed with ${settled.failure.code}: ${settled.failure.detail}`,
		);
	return settled.output;
}

function offer({ source }: Instance, offers: readonly Offer[]): void {
	for (const { id, version, bytes } of offers)
		source.serve(`${id.replace("/", "-")}-${version}.tar.gz`, bytes);
	source.serve(
		SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: offers.map(({ id, version, requires, bytes, sha256 }) => ({
				id,
				version,
				requires: requires ?? {},
				artifact: {
					url: source.urlOf(`${id.replace("/", "-")}-${version}.tar.gz`).href,
					sha256: sha256 ?? sha256Of(bytes),
				},
			})),
			signature: null,
		}),
	);
}

const GALLERY_1 = artifactOf(GALLERY, "1.0.0");

const GALLERY_2 = artifactOf(GALLERY, "2.0.0");

const GALLERY_3 = artifactOf(GALLERY, "3.0.0");

function confirmed(version: string, bytes: Uint8Array) {
	return {
		plugin: GALLERY,
		version,
		digest: sha256Of(bytes),
		isFullAccessAcknowledged: true,
	};
}

async function startWithGalleryInstalled(
	maxArtifactBytes = MAX_ARTIFACT_BYTES,
): Promise<Instance> {
	const instance = await startInstance(maxArtifactBytes);
	offer(instance, [{ id: GALLERY, version: "1.0.0", bytes: GALLERY_1 }]);
	await succeeded(
		call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		}),
	);
	await succeeded(
		call(
			instance.harness,
			ADMIN,
			"core.installPlugin",
			confirmed("1.0.0", GALLERY_1),
		),
	);
	return instance;
}

const NOTES_1 = artifactOf(NOTES, "1.0.0", {
	requires: { [GALLERY]: "^1.0.0" },
});

async function startWithNotesRequiringGallery(): Promise<Instance> {
	const instance = await startInstance();
	offer(instance, [
		{ id: GALLERY, version: "1.0.0", bytes: GALLERY_1 },
		{
			id: NOTES,
			version: "1.0.0",
			bytes: NOTES_1,
			requires: { [GALLERY]: "^1.0.0" },
		},
	]);
	await succeeded(
		call(instance.harness, ADMIN, "core.addSource", {
			url: instance.source.urlOf(SOURCE_FILE).href,
		}),
	);
	for (const [plugin, bytes] of [
		[GALLERY, GALLERY_1],
		[NOTES, NOTES_1],
	] as const) {
		await succeeded(
			call(instance.harness, ADMIN, "core.installPlugin", {
				plugin,
				version: "1.0.0",
				digest: sha256Of(bytes),
				isFullAccessAcknowledged: true,
			}),
		);
		await succeeded(
			call(instance.harness, ADMIN, "core.activatePlugin", { plugin }),
		);
	}
	return instance;
}

async function startWithGalleryUpdateFound(): Promise<Instance> {
	const instance = await startWithGalleryInstalled();
	offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);
	await succeeded(call(instance.harness, ADMIN, "core.checkForUpdates", {}));
	return instance;
}

function update(instance: Instance, input: unknown) {
	return call(instance.harness, ADMIN, "core.updatePlugin", input);
}

const installedPlugins = z.object({
	isRestartPending: z.boolean(),
	plugins: z.array(
		z.object({
			plugin: z.string(),
			version: z.string(),
			isRestartPending: z.boolean(),
			availableUpdate: z
				.object({ version: z.string(), digest: z.string() })
				.nullable(),
		}),
	),
});

async function listedPlugins({ harness }: Instance) {
	return installedPlugins.parse(
		await succeeded(call(harness, ADMIN, "core.listInstalledPlugins", {})),
	);
}

const storedRow = z.object({
	version: z.string(),
	digest: z.string(),
	artifact: z.instanceof(Uint8Array),
	active: z.boolean(),
});

async function storedGallery({ harness }: Instance) {
	return z.array(storedRow).parse(
		await harness.sql`
			SELECT version, digest, artifact, active FROM core.plugins
			WHERE publisher = 'acme' AND name = 'gallery'`,
	);
}

async function untilWaitingForALock(
	{ harness }: Instance,
	call: Promise<OperationResult>,
): Promise<"waiting for a lock" | "ended"> {
	let hasEnded = false;
	void call.then(() => {
		hasEnded = true;
	});
	while (!hasEnded) {
		const waiting = await harness.sql`
			SELECT pid FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`;
		if (waiting.length > 0) return "waiting for a lock";
	}
	return "ended";
}

async function auditEntries({ harness }: Instance): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 2,
			cursor: null,
		}),
	);
}

describe("checking the sources for updates", () => {
	test("names each installed plugin a source offers in a newer version, with its digest", async () => {
		const instance = await startWithGalleryInstalled();
		offer(instance, [
			{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 },
			{ id: MAPS, version: "1.0.0", bytes: artifactOf(MAPS, "1.0.0") },
		]);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toEqual({
			sources: [
				{
					publisher: "acme",
					url: instance.source.urlOf(SOURCE_FILE).href,
					failure: null,
				},
			],
			updates: [
				{
					plugin: GALLERY,
					installedVersion: "1.0.0",
					version: "2.0.0",
					digest: sha256Of(GALLERY_2),
				},
			],
		});
	});

	test("shows the update in the plugin administration once the check found it", async () => {
		const instance = await startWithGalleryInstalled();
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);
		const before = await listedPlugins(instance);

		await succeeded(call(instance.harness, ADMIN, "core.checkForUpdates", {}));

		expect({
			before: before.plugins,
			after: (await listedPlugins(instance)).plugins,
		}).toMatchObject({
			before: [{ plugin: GALLERY, availableUpdate: null }],
			after: [
				{
					plugin: GALLERY,
					version: "1.0.0",
					availableUpdate: { version: "2.0.0", digest: sha256Of(GALLERY_2) },
				},
			],
		});
	});

	test("offers no update while the source offers the installed or an older version", async () => {
		const instance = await startWithGalleryInstalled();
		offer(instance, [
			{ id: GALLERY, version: "0.9.0", bytes: artifactOf(GALLERY, "0.9.0") },
		]);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toMatchObject({ updates: [] });
		expect((await listedPlugins(instance)).plugins).toMatchObject([
			{ plugin: GALLERY, availableUpdate: null },
		]);
	});

	test("names the code of a source that fails and keeps what it offered before", async () => {
		const instance = await startWithGalleryUpdateFound();
		instance.source.answerWithServerError(SOURCE_FILE);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toMatchObject({
			sources: [
				{ publisher: "acme", failure: { code: "core.source_server_error" } },
			],
			updates: [{ plugin: GALLERY, version: "2.0.0" }],
		});
	});

	test("fetches a private source with its token and names the update it offers", async () => {
		const token = "token-of-acme";
		const instance = await startInstance();
		instance.source.requireToken(token);
		offer(instance, [{ id: GALLERY, version: "1.0.0", bytes: GALLERY_1 }]);
		await succeeded(
			call(instance.harness, ADMIN, "core.addPrivateSource", {
				url: instance.source.urlOf(SOURCE_FILE).href,
				token,
			}),
		);
		await succeeded(
			call(
				instance.harness,
				ADMIN,
				"core.installPlugin",
				confirmed("1.0.0", GALLERY_1),
			),
		);
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toMatchObject({
			sources: [{ publisher: "acme", failure: null }],
			updates: [{ plugin: GALLERY, version: "2.0.0" }],
		});
	});

	test("counts a private source whose token cannot be opened as not served and still checks the others", async () => {
		const token = "token-of-beta";
		const instance = await startWithGalleryInstalled();
		const beta = startFakeSource();
		stops.push(beta.stop);
		beta.requireToken(token);
		beta.serve(
			SOURCE_FILE,
			JSON.stringify({
				format: 1,
				publisher: "beta",
				plugins: [],
				signature: null,
			}),
		);
		await succeeded(
			call(instance.harness, ADMIN, "core.addPrivateSource", {
				url: beta.urlOf(SOURCE_FILE).href,
				token,
			}),
		);
		await instance.harness.sql`
			UPDATE core.secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 255)
			WHERE scope = 'instance' AND name = 'core.source.beta'`;
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);

		const checked = await succeeded(
			call(instance.harness, ADMIN, "core.checkForUpdates", {}),
		);

		expect(checked).toMatchObject({
			sources: [
				{ publisher: "acme", failure: null },
				{
					publisher: "beta",
					failure: {
						code: "core.source_not_served",
						detail: `the token of the source at ${beta.urlOf(SOURCE_FILE).href} cannot be opened with the SECRETS_KEY of the instance`,
					},
				},
			],
			updates: [{ plugin: GALLERY, version: "2.0.0" }],
		});
	});

	test("runs every day at 04:00 UTC as a cron job of the core", async () => {
		const instance = await startWithGalleryInstalled();
		await instance.harness.runJobs();
		const availableAt = async (at: string) => {
			instance.advanceTo(new Date(at));
			await instance.harness.runJobs();
			const [gallery] = (await listedPlugins(instance)).plugins;
			return gallery?.availableUpdate?.version ?? null;
		};

		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);
		const beforeFirstDay = await availableAt("2026-12-02T03:59:00.000Z");
		const onFirstDay = await availableAt("2026-12-02T04:00:00.000Z");
		offer(instance, [{ id: GALLERY, version: "3.0.0", bytes: GALLERY_3 }]);
		const beforeSecondDay = await availableAt("2026-12-03T03:59:00.000Z");
		const onSecondDay = await availableAt("2026-12-03T04:00:00.000Z");

		expect({
			beforeFirstDay,
			onFirstDay,
			beforeSecondDay,
			onSecondDay,
		}).toEqual({
			beforeFirstDay: null,
			onFirstDay: "2.0.0",
			beforeSecondDay: "2.0.0",
			onSecondDay: "3.0.0",
		});
	});

	test("counts a source slower than an attempt of the daily job allows as not checked and stores what the others offer", async () => {
		const instance = await startWithGalleryInstalled();
		const slow = startFakeSource();
		stops.push(slow.stop);
		slow.serve(
			SOURCE_FILE,
			JSON.stringify({
				format: 1,
				publisher: "beta",
				plugins: [],
				signature: null,
			}),
		);
		await succeeded(
			call(instance.harness, ADMIN, "core.addSource", {
				url: slow.urlOf(SOURCE_FILE).href,
			}),
		);
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);
		const fetching = sourcesClientOf({
			fetch: instance.source.fetch,
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: MAX_ARTIFACT_BYTES,
		});
		const healthy = instance.source.urlOf(SOURCE_FILE);
		const answered = await fetching.fetchSource(healthy, null);
		const sources: SourcesClient = {
			fetchSource: async (url) =>
				url.href === healthy.href
					? answered
					: new Promise<SourceFetch>(() => {}),
			fetchArtifact: fetching.fetchArtifact,
		};
		const attemptTimer = manualTimer();
		const { logger, entries } = recordingLogger();
		const job = checkForUpdatesJob(
			{ sources, secretsKey: testSecretsKey() },
			{ ms: ATTEMPT_TIMEOUT_MS, setTimer: attemptTimer.setTimer },
			logger,
		);
		const deadlineSet = attemptTimer.set();

		const running = job.run(
			{ id: "check", name: job.name, attempt: 1, dueAt: INSTALLED_AT },
			{
				sql: instance.harness.sql,
				now: () => INSTALLED_AT,
				newId: () => crypto.randomUUID(),
				random: () => 0.5,
				invoke: () => Promise.reject(new Error("the check invokes nothing")),
			},
		);
		await deadlineSet;
		await new Promise(setImmediate);
		attemptTimer.expire();
		await running;

		expect(attemptTimer.delaysMs[0]).toBeLessThan(ATTEMPT_TIMEOUT_MS);
		expect(entries).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "source not checked",
				publisher: "beta",
				code: "core.source_timed_out",
			}),
		);
		expect((await listedPlugins(instance)).plugins).toMatchObject([
			{ plugin: GALLERY, availableUpdate: { version: "2.0.0" } },
		]);
	});

	test("denies a user who is not the instance admin, without fetching a source", async () => {
		const instance = await startWithGalleryInstalled();
		const requestedBefore = instance.source.requestedPaths().length;

		const result = await call(
			instance.harness,
			ALICE,
			"core.checkForUpdates",
			{},
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(instance.source.requestedPaths()).toHaveLength(requestedBefore);
		expect(await auditEntries(instance)).toMatchObject({
			entries: [
				{ operation: "core.checkForUpdates", actor: ALICE, result: "denied" },
				{ operation: "core.installPlugin" },
			],
		});
	});
});

describe("updating a plugin", () => {
	test("stores the confirmed version, digest and artifact and keeps the plugin as marked", async () => {
		const instance = await startWithGalleryUpdateFound();

		const updated = await succeeded(
			update(instance, confirmed("2.0.0", GALLERY_2)),
		);

		expect(updated).toEqual({
			plugin: GALLERY,
			version: "2.0.0",
			digest: sha256Of(GALLERY_2),
			replacedVersion: "1.0.0",
			source: {
				publisher: "acme",
				url: instance.source.urlOf(SOURCE_FILE).href,
			},
			missingRequirements: [],
		});
		expect(await storedGallery(instance)).toEqual([
			{
				version: "2.0.0",
				digest: sha256Of(GALLERY_2),
				artifact: GALLERY_2,
				active: false,
			},
		]);
		expect((await listedPlugins(instance)).plugins).toMatchObject([
			{ plugin: GALLERY, version: "2.0.0", availableUpdate: null },
		]);
	});

	test("tells the Worker-Prozesse that the installed plugins changed", async () => {
		const instance = await startWithGalleryUpdateFound();
		const change = await listenForActivePluginsChange(instance.harness.sql);

		await succeeded(update(instance, confirmed("2.0.0", GALLERY_2)));

		await change.notified;
		await change.stop();
	});

	test("waits while a start holds the migration lock and stores the version once it is released", async () => {
		const instance = await startWithGalleryUpdateFound();
		const held = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const start = withMigrationLock(
			{
				databaseUrl: new Secret(instance.harness.databaseUrl),
				connectionTimeoutMs: 2_000,
				statementTimeoutMs: 5_000,
				logger: recordingLogger().logger,
			},
			new AbortController().signal,
			async () => {
				held.resolve();
				await released.promise;
			},
		);
		await held.promise;

		const updating = update(instance, confirmed("2.0.0", GALLERY_2));
		const whileLocked = await untilWaitingForALock(instance, updating);
		const storedWhileLocked = await storedGallery(instance);
		released.resolve();
		await start;

		expect(whileLocked).toBe("waiting for a lock");
		expect(storedWhileLocked).toMatchObject([{ version: "1.0.0" }]);
		expect(await updating).toMatchObject({ ok: true });
		expect(await storedGallery(instance)).toMatchObject([{ version: "2.0.0" }]);
	});

	test("records an audit entry naming plugin, new version, digest and source", async () => {
		const instance = await startWithGalleryUpdateFound();
		await succeeded(update(instance, confirmed("2.0.0", GALLERY_2)));

		expect(await auditEntries(instance)).toMatchObject({
			entries: [
				{
					operation: "core.updatePlugin",
					actor: ADMIN,
					result: "succeeded",
					plugin: {
						plugin: GALLERY,
						version: "2.0.0",
						digest: sha256Of(GALLERY_2),
					},
					source: {
						publisher: "acme",
						url: instance.source.urlOf(SOURCE_FILE).href,
					},
				},
				{ operation: "core.checkForUpdates", result: "succeeded" },
			],
		});
	});

	test("denies a user who is not the instance admin, without fetching the artifact or changing the plugin", async () => {
		const instance = await startWithGalleryUpdateFound();
		const requestedBefore = instance.source.requestedPaths().length;

		const result = await call(
			instance.harness,
			ALICE,
			"core.updatePlugin",
			confirmed("2.0.0", GALLERY_2),
		);

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(instance.source.requestedPaths()).toHaveLength(requestedBefore);
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
		expect(await auditEntries(instance)).toMatchObject({
			entries: [
				{ operation: "core.updatePlugin", actor: ALICE, result: "denied" },
				{ operation: "core.checkForUpdates" },
			],
		});
	});
});

describe("the confirmation of an update", () => {
	test("is refused without the acknowledgement that the plugin sees all data of the instance", async () => {
		const instance = await startWithGalleryUpdateFound();

		const result = await update(instance, {
			...confirmed("2.0.0", GALLERY_2),
			isFullAccessAcknowledged: false,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "invalid_input" },
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("is refused when the source now offers another version or digest than the confirmed one", async () => {
		const instance = await startWithGalleryUpdateFound();
		const newer = artifactOf(GALLERY, "2.1.0");
		offer(instance, [{ id: GALLERY, version: "2.1.0", bytes: newer }]);

		const result = await update(instance, confirmed("2.0.0", GALLERY_2));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_offer_changed" },
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("is refused for a version that is not newer than the installed one", async () => {
		const instance = await startWithGalleryInstalled();
		const older = artifactOf(GALLERY, "0.9.0");
		offer(instance, [{ id: GALLERY, version: "0.9.0", bytes: older }]);

		const result = await update(instance, confirmed("0.9.0", older));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_update_not_newer" },
		});
	});

	test("is refused for a plugin that is not installed", async () => {
		const instance = await startWithGalleryUpdateFound();
		const maps = artifactOf(MAPS, "1.0.0");
		offer(instance, [{ id: MAPS, version: "1.0.0", bytes: maps }]);

		const result = await update(instance, {
			plugin: MAPS,
			version: "1.0.0",
			digest: sha256Of(maps),
			isFullAccessAcknowledged: true,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.plugin_not_installed" },
		});
	});

	test("is refused when the source answers with a server error", async () => {
		const instance = await startWithGalleryUpdateFound();
		instance.source.answerWithServerError(SOURCE_FILE);

		const result = await update(instance, confirmed("2.0.0", GALLERY_2));

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_server_error" },
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("is refused when the source now names another publisher", async () => {
		const instance = await startWithGalleryUpdateFound();
		instance.source.serve(
			SOURCE_FILE,
			JSON.stringify({
				format: 1,
				publisher: "globex",
				plugins: [],
				signature: null,
			}),
		);

		const result = await update(instance, confirmed("2.0.0", GALLERY_2));

		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "rejected", code: "core.source_publisher_changed" },
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("is refused for a plugin whose source the instance admin removed", async () => {
		const instance = await startWithGalleryUpdateFound();
		await succeeded(
			call(instance.harness, ADMIN, "core.removeSource", { publisher: "acme" }),
		);

		const result = await update(instance, confirmed("2.0.0", GALLERY_2));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.source_not_found" },
		});
	});
});

describe("the checks of an update", () => {
	test("reject an artifact whose bytes do not match the digest of the source", async () => {
		const instance = await startWithGalleryInstalled();
		const claimed = sha256Of(
			artifactOf(GALLERY, "2.0.0", { requires: { "acme/x": "^1" } }),
		);
		offer(instance, [
			{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2, sha256: claimed },
		]);

		const result = await update(instance, {
			...confirmed("2.0.0", GALLERY_2),
			digest: claimed,
		});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.artifact_digest_mismatch" },
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("reject an artifact whose manifest names another version than the source", async () => {
		const instance = await startWithGalleryInstalled();
		const mislabelled = artifactOf(GALLERY, "3.0.0");
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: mislabelled }]);

		const result = await update(instance, confirmed("2.0.0", mislabelled));

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "core.artifact_version_mismatch" },
		});
	});

	test("reject an artifact that decompresses to more than 128 MiB as too large", async () => {
		const instance = await startWithGalleryInstalled(256 * 1024);
		const bomb = gzippedZeros(MAX_ARTIFACT_ARCHIVE_BYTES + 1);
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: bomb }]);

		const result = await update(instance, confirmed("2.0.0", bomb));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_too_large",
				detail: expect.stringContaining(String(MAX_ARTIFACT_ARCHIVE_BYTES)),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("reject a version whose workbench range the version of the instance misses, keeping the installed one", async () => {
		const instance = await startWithGalleryInstalled();
		const incompatible = artifactOf(GALLERY, "2.0.0", {
			workbench: "^3.0.0",
		});
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: incompatible }]);

		const result = await update(instance, confirmed("2.0.0", incompatible));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.plugin_incompatible_workbench",
				detail: expect.stringContaining("this instance is 2.4.0"),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([{ version: "1.0.0" }]);
	});

	test("reject a version outside the range an active plugin requires, naming that plugin", async () => {
		const instance = await startWithNotesRequiringGallery();
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);

		const result = await update(instance, confirmed("2.0.0", GALLERY_2));

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_required",
				detail: expect.stringContaining(`"${NOTES}" (^1.0.0)`),
			},
		});
		expect(await storedGallery(instance)).toMatchObject([
			{ version: "1.0.0", artifact: GALLERY_1, active: true },
		]);
	});

	test("accept a version inside the range an active plugin requires", async () => {
		const instance = await startWithNotesRequiringGallery();
		const compatible = artifactOf(GALLERY, "1.1.0");
		offer(instance, [{ id: GALLERY, version: "1.1.0", bytes: compatible }]);

		await succeeded(update(instance, confirmed("1.1.0", compatible)));

		expect(await storedGallery(instance)).toMatchObject([
			{ version: "1.1.0", active: true },
		]);
	});

	test("name the required plugins that are missing but offered", async () => {
		const instance = await startWithGalleryInstalled();
		const requiring = artifactOf(GALLERY, "2.0.0", {
			requires: { [MAPS]: "^1.0.0" },
		});
		offer(instance, [
			{
				id: GALLERY,
				version: "2.0.0",
				bytes: requiring,
				requires: { [MAPS]: "^1.0.0" },
			},
			{ id: MAPS, version: "1.0.0", bytes: artifactOf(MAPS, "1.0.0") },
		]);

		const updated = await succeeded(
			update(instance, confirmed("2.0.0", requiring)),
		);

		expect(updated).toMatchObject({
			missingRequirements: [{ plugin: MAPS, range: "^1.0.0" }],
		});
	});
});

describe("updating a plugin from a private source", () => {
	test("fetches the source and the new artifact with the token of the source", async () => {
		const token = "s3cr3t-token-of-acme";
		const instance = await startInstance();
		instance.source.requireToken(token);
		offer(instance, [{ id: GALLERY, version: "1.0.0", bytes: GALLERY_1 }]);
		await succeeded(
			call(instance.harness, ADMIN, "core.addPrivateSource", {
				url: instance.source.urlOf(SOURCE_FILE).href,
				token,
			}),
		);
		await succeeded(
			call(
				instance.harness,
				ADMIN,
				"core.installPlugin",
				confirmed("1.0.0", GALLERY_1),
			),
		);
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);

		const updated = await call(
			instance.harness,
			ADMIN,
			"core.updatePlugin",
			confirmed("2.0.0", GALLERY_2),
		);

		expect(updated).toMatchObject({
			ok: true,
			output: { plugin: GALLERY, version: "2.0.0" },
		});
		expect(
			instance.source.authorizationsOf(
				`${GALLERY.replace("/", "-")}-2.0.0.tar.gz`,
			),
		).toEqual([`Bearer ${token}`]);
	});

	test("is rejected as not served without a request when the token of the source cannot be opened", async () => {
		const token = "s3cr3t-token-of-acme";
		const instance = await startInstance();
		instance.source.requireToken(token);
		offer(instance, [{ id: GALLERY, version: "1.0.0", bytes: GALLERY_1 }]);
		await succeeded(
			call(instance.harness, ADMIN, "core.addPrivateSource", {
				url: instance.source.urlOf(SOURCE_FILE).href,
				token,
			}),
		);
		await succeeded(
			call(
				instance.harness,
				ADMIN,
				"core.installPlugin",
				confirmed("1.0.0", GALLERY_1),
			),
		);
		offer(instance, [{ id: GALLERY, version: "2.0.0", bytes: GALLERY_2 }]);
		await instance.harness.sql`
			UPDATE core.secrets SET ciphertext = set_byte(ciphertext, 0, get_byte(ciphertext, 0) # 255)
			WHERE scope = 'instance' AND name = 'core.source.acme'`;
		const requestedBefore = instance.source.requestedPaths().length;

		const updated = await call(
			instance.harness,
			ADMIN,
			"core.updatePlugin",
			confirmed("2.0.0", GALLERY_2),
		);

		expect(updated).toMatchObject({
			ok: false,
			failure: {
				code: "core.source_not_served",
				detail: `the token of the source at ${instance.source.urlOf(SOURCE_FILE).href} cannot be opened with the SECRETS_KEY of the instance`,
			},
		});
		expect(instance.source.requestedPaths()).toHaveLength(requestedBefore);
	});
});
