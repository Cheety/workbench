import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Actor,
	actorId,
	defineEvent,
	defineEventSubscription,
	defineJob,
	defineOperation,
	definePlugin,
	eventSubscriptionCapability,
	type OperationInvocation,
	type OperationInvoker,
} from "@workbench/sdk";
import { SQL } from "bun";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import { installBuiltInPluginsOnFirstStart } from "./installed-plugins.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { expectingDeclaredErrors } from "./testing/declared-errors.ts";
import { listenForActivePluginsChange } from "./testing/installed-plugins.ts";
import {
	manualTimer,
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
	sourcesClientOf,
	startFakeSource,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { tarball } from "./testing/tarballs.ts";

const CHECKED_OPERATIONS = [
	"core.listInstalledPlugins",
	"core.activatePlugin",
	"core.deactivatePlugin",
	"core.getRestartStatus",
	"core.restartInstance",
	"core.addSource",
	"core.removeSource",
	"core.installPlugin",
];

const ADMIN: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-a000-0000000ad312"),
};

const ALICE: Actor = {
	kind: "user",
	id: actorId("00000000-0000-4000-9000-00000000a11c"),
};

const NOTES: PluginPackage = {
	packageName: "@acme/plugin-notes",
	pluginId: "acme/notes",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({ manifest: { name: "acme/notes" } }),
};

const BOARD: PluginPackage = {
	packageName: "@acme/plugin-board",
	pluginId: "acme/board",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/board", requires: { "acme/notes": "^1.0.0" } },
		}),
};

const KANBAN: PluginPackage = {
	packageName: "@acme/plugin-kanban",
	pluginId: "acme/kanban",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/kanban", requires: { "acme/notes": "^1.0.0" } },
		}),
};

const GALLERY: PluginPackage = {
	packageName: "@acme/plugin-gallery",
	pluginId: "acme/gallery",
	version: "1.0.0",
	loadDefinition: async () =>
		definePlugin({
			manifest: { name: "acme/gallery", requires: { "acme/maps": "^1.0.0" } },
		}),
};

const NOTES_DIGEST = "a".repeat(64);

const BOARD_DIGEST = "b".repeat(64);

const KANBAN_DIGEST = "c".repeat(64);

const WEATHER_DIGEST = "d".repeat(64);

const FORECAST_DIGEST = "e".repeat(64);

const GALLERY_DIGEST = "f".repeat(64);

const INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

type InstalledPlugin = {
	readonly id: string;
	readonly version: string;
	readonly digest: string;
	readonly isMarkedActive: boolean;
	readonly requires: Readonly<Record<string, string>> | "not_described";
	readonly optional?: Readonly<Record<string, string>>;
};

const INSTALLED: readonly InstalledPlugin[] = [
	{
		id: "acme/notes",
		version: "1.0.0",
		digest: NOTES_DIGEST,
		isMarkedActive: true,
		requires: {},
	},
	{
		id: "acme/board",
		version: "1.0.0",
		digest: BOARD_DIGEST,
		isMarkedActive: true,
		requires: { "acme/notes": "^1.0.0" },
	},
	{
		id: "acme/kanban",
		version: "1.0.0",
		digest: KANBAN_DIGEST,
		isMarkedActive: true,
		requires: "not_described",
	},
	{
		id: "acme/weather",
		version: "2.1.0",
		digest: WEATHER_DIGEST,
		isMarkedActive: false,
		requires: "not_described",
	},
];

const INSTALLED_GALLERY: InstalledPlugin = {
	id: "acme/gallery",
	version: "1.0.0",
	digest: GALLERY_DIGEST,
	isMarkedActive: true,
	requires: { "acme/maps": "^1.0.0" },
};

type InstanceSetup = {
	readonly plugins: readonly PluginPackage[];
	readonly installed: readonly InstalledPlugin[];
	readonly rejectedPlugins: readonly string[];
};

const INSTANCE: InstanceSetup = {
	plugins: [NOTES, BOARD, KANBAN],
	installed: INSTALLED,
	rejectedPlugins: [],
};

const INSTANCE_REJECTING_GALLERY: InstanceSetup = {
	plugins: [NOTES, BOARD, KANBAN, GALLERY],
	installed: [...INSTALLED, INSTALLED_GALLERY],
	rejectedPlugins: ["acme/gallery"],
};

function forecast(
	requires: Readonly<Record<string, string>>,
	isMarkedActive = false,
): InstalledPlugin {
	return {
		id: "acme/forecast",
		version: "1.0.0",
		digest: FORECAST_DIGEST,
		isMarkedActive,
		requires,
	};
}

function artifactOf({
	id,
	version,
	requires,
	optional,
}: InstalledPlugin): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin: id,
		version,
		essential: false,
		...(requires === "not_described" ? {} : { requires }),
		...(optional === undefined ? {} : { optional }),
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: "export default {};" },
	]);
}

async function install(
	harness: OperationHarness,
	plugin: InstalledPlugin,
): Promise<void> {
	const [publisher, name] = plugin.id.split("/");
	await harness.sql`
		INSERT INTO core.plugins (publisher, name, version, digest, source, active, artifact, installed_at)
		VALUES (${publisher}, ${name}, ${plugin.version}, ${plugin.digest}, 'built_in', ${plugin.isMarkedActive}, ${artifactOf(plugin)}, ${INSTALLED_AT})`;
}

const harnesses: OperationHarness[] = [];

const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
	for (const stop of stops.splice(0)) await stop();
});

async function startInstance({
	plugins,
	installed,
	rejectedPlugins,
}: InstanceSetup = INSTANCE): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins,
		rejectedPlugins,
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	for (const plugin of installed) await install(harness, plugin);
	return expectingDeclaredErrors(harness, CHECKED_OPERATIONS);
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

const listedAuditEntries = z.object({
	entries: z.array(z.looseObject({ operation: z.string() })),
});

async function auditEntries(harness: OperationHarness): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 10,
			cursor: null,
		}),
	);
}

const ATLAS = "globex/atlas";

const ATLAS_SOURCE_FILE = "workbench-source.json";

const ATLAS_ARTIFACT_FILE = "globex-atlas-1.0.0.tar.gz";

const ATLAS_BYTES = artifactOf({
	id: ATLAS,
	version: "1.0.0",
	digest: "",
	isMarkedActive: false,
	requires: {},
});

const ATLAS_DIGEST = sha256Of(ATLAS_BYTES);

const WORKBENCH_REFERENCE = "workbench/reference";

const WORKBENCH_DEFAULT_LAYOUT = "workbench/default-layout";

function builtInArtifactOf(
	id: string,
	kind: "essential" | "optional",
): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin: id,
		version: "1.0.0",
		essential: kind === "essential",
		requires: {},
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: "export default {};" },
	]);
}

const WORKBENCH_REFERENCE_BYTES = builtInArtifactOf(
	WORKBENCH_REFERENCE,
	"optional",
);

const WORKBENCH_REFERENCE_DIGEST = sha256Of(WORKBENCH_REFERENCE_BYTES);

const WORKBENCH_DEFAULT_LAYOUT_BYTES = builtInArtifactOf(
	WORKBENCH_DEFAULT_LAYOUT,
	"essential",
);

const WORKBENCH_DEFAULT_LAYOUT_DIGEST = sha256Of(
	WORKBENCH_DEFAULT_LAYOUT_BYTES,
);

async function writeBuiltInWorkbenchSource(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "workbench-built-in-"));
	stops.push(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "workbench");
	await mkdir(directory, { recursive: true });
	const offers = [
		{
			id: WORKBENCH_REFERENCE,
			fileName: "workbench-reference-1.0.0.tar.gz",
			bytes: WORKBENCH_REFERENCE_BYTES,
			digest: WORKBENCH_REFERENCE_DIGEST,
		},
		{
			id: WORKBENCH_DEFAULT_LAYOUT,
			fileName: "workbench-default-layout-1.0.0.tar.gz",
			bytes: WORKBENCH_DEFAULT_LAYOUT_BYTES,
			digest: WORKBENCH_DEFAULT_LAYOUT_DIGEST,
		},
	];
	for (const { fileName, bytes } of offers)
		await Bun.write(join(directory, fileName), bytes);
	await writeFile(
		join(directory, "workbench-source.json"),
		JSON.stringify({
			format: 1,
			publisher: "workbench",
			plugins: offers.map(({ id, fileName, digest }) => ({
				id,
				version: "1.0.0",
				artifact: {
					url: `https://built-in.workbench.invalid/workbench/${fileName}`,
					sha256: digest,
				},
			})),
			signature: null,
		}),
	);
	return root;
}

async function startWithInstalledFromSource() {
	const sourcesDirectory = await writeBuiltInWorkbenchSource();
	const source = startFakeSource();
	stops.push(source.stop);
	const rawHarness = await startOperationHarness({
		plugins: [],
		instanceAdmins: [ADMIN],
		connections: 4,
		sources: sourcesClientOf({
			fetch: source.fetch,
			setTimer: manualTimer().setTimer,
			maxArtifactBytes: 64 * 1024,
		}),
	});
	harnesses.push(rawHarness);
	await installBuiltInPluginsOnFirstStart(rawHarness.sql, {
		sourcesDirectory,
		now: () => INSTALLED_AT,
		logger: recordingLogger(() => INSTALLED_AT).logger,
	});
	const harness = expectingDeclaredErrors(rawHarness, CHECKED_OPERATIONS);
	source.serve(
		"acme-source.json",
		JSON.stringify({
			format: 1,
			publisher: "acme",
			plugins: [],
			signature: null,
		}),
	);
	await succeeded(
		call(harness, ADMIN, "core.addSource", {
			url: source.urlOf("acme-source.json").href,
		}),
	);
	source.serve(ATLAS_ARTIFACT_FILE, ATLAS_BYTES);
	source.serve(
		ATLAS_SOURCE_FILE,
		JSON.stringify({
			format: 1,
			publisher: "globex",
			plugins: [
				{
					id: ATLAS,
					version: "1.0.0",
					requires: {},
					artifact: {
						url: source.urlOf(ATLAS_ARTIFACT_FILE).href,
						sha256: ATLAS_DIGEST,
					},
				},
			],
			signature: null,
		}),
	);
	const sourceUrl = source.urlOf(ATLAS_SOURCE_FILE).href;
	await succeeded(call(harness, ADMIN, "core.addSource", { url: sourceUrl }));
	await succeeded(
		call(harness, ADMIN, "core.installPlugin", {
			plugin: ATLAS,
			version: "1.0.0",
			digest: ATLAS_DIGEST,
			isFullAccessAcknowledged: true,
		}),
	);
	return { harness, sourceUrl };
}

async function isMarkedActive(
	harness: OperationHarness,
	id: string,
): Promise<boolean> {
	const [publisher, name] = id.split("/");
	const [row] = await harness.sql`
		SELECT active FROM core.plugins
		WHERE publisher = ${publisher} AND name = ${name}`;
	return z.object({ active: z.boolean() }).parse(row).active;
}

const pidRow = z.object({ pid: z.number() });

async function holdAdvisoryLock(
	databaseUrl: string,
	lockKey: number,
): Promise<{ readonly pid: number; release(): Promise<void> }> {
	const sql = new SQL(databaseUrl, { max: 1 });
	const ready = Promise.withResolvers<number>();
	const released = Promise.withResolvers<void>();
	const transaction = sql.begin(async (tx) => {
		const [row] = z
			.tuple([pidRow])
			.parse([...(await tx`SELECT pg_backend_pid() AS pid`)]);
		await tx`SELECT pg_advisory_xact_lock(${lockKey})`;
		ready.resolve(row.pid);
		await released.promise;
	});
	transaction.catch((error: unknown) => ready.reject(error));
	let releasing: Promise<void> | undefined;
	const release = () => {
		releasing ??= (async () => {
			released.resolve();
			await Promise.allSettled([transaction]);
			await sql.close();
		})();
		return releasing;
	};
	try {
		return { pid: await ready.promise, release };
	} catch (error) {
		await release();
		throw error;
	}
}

async function untilBlockedBy(
	sql: SQL,
	blockerPid: number,
	operation: Promise<OperationResult>,
): Promise<number> {
	let hasEnded = false;
	void operation.then(
		() => {
			hasEnded = true;
		},
		() => {
			hasEnded = true;
		},
	);
	while (!hasEnded) {
		const [waiting] = z.array(pidRow).parse(
			await sql`
				SELECT pid::integer AS pid FROM pg_stat_activity
				WHERE datname = current_database()
					AND ${blockerPid}::integer = ANY(pg_blocking_pids(pid))`,
		);
		if (waiting !== undefined) return waiting.pid;
	}
	throw new Error(
		`operation finished before blocking on backend ${blockerPid}`,
	);
}

describe("deactivating a plugin", () => {
	test("marks it inactive and reports the restart it waits for", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		expect(output).toMatchObject({ isRestartPending: true });
		expect(await isMarkedActive(harness, "acme/kanban")).toBe(false);
	});

	test("answers with the plugin and a pending restart", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		expect(output).toEqual({
			plugin: "acme/kanban",
			version: "1.0.0",
			digest: KANBAN_DIGEST,
			source: null,
			isMarkedActive: false,
			isRestartPending: true,
		});
	});

	test("that is not loaded reports no pending restart", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/weather" }),
		);

		expect(output).toMatchObject({
			isMarkedActive: false,
			isRestartPending: false,
		});
	});

	test("that the kernel rejected at the start reports a pending restart", async () => {
		const harness = await startInstance(INSTANCE_REJECTING_GALLERY);

		const output = await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/gallery" }),
		);

		expect(output).toMatchObject({
			isMarkedActive: false,
			isRestartPending: true,
		});
	});

	test("is rejected while active plugins require it, naming them", async () => {
		const harness = await startInstance();

		const result = await call(harness, ADMIN, "core.deactivatePlugin", {
			plugin: "acme/notes",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_required",
				detail: expect.stringContaining('"acme/board", "acme/kanban"'),
			},
		});
		expect(await isMarkedActive(harness, "acme/notes")).toBe(true);
	});

	test("is rejected while a plugin activated since the start requires it, naming it", async () => {
		const harness = await startInstance();
		await install(harness, forecast({ "acme/weather": "^2.0.0" }));
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/forecast" }),
		);

		const result = await call(harness, ADMIN, "core.deactivatePlugin", {
			plugin: "acme/weather",
		});

		expect(result).toMatchObject({
			ok: false,
			failure: {
				code: "core.plugin_required",
				detail: expect.stringContaining('"acme/forecast"'),
			},
		});
		expect(await isMarkedActive(harness, "acme/weather")).toBe(true);
	});

	test("succeeds once the plugins requiring it are marked inactive", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/board" }),
		);
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		const result = await call(harness, ADMIN, "core.deactivatePlugin", {
			plugin: "acme/notes",
		});

		expect(result).toMatchObject({ ok: true });
	});
});

describe.each([
	{ operation: "core.activatePlugin", plugin: "acme/weather" },
	{ operation: "core.deactivatePlugin", plugin: "acme/kanban" },
])("$operation", ({ operation, plugin }) => {
	test("tells the Worker-Prozesse that the active plugins changed", async () => {
		const harness = await startInstance();
		const change = await listenForActivePluginsChange(harness.sql);

		await succeeded(call(harness, ADMIN, operation, { plugin }));

		await change.notified;
		await change.stop();
	});
});

describe("activating a plugin", () => {
	test("marks it active and reports the restart it waits for", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);

		expect(output).toEqual({
			plugin: "acme/weather",
			version: "2.1.0",
			digest: WEATHER_DIGEST,
			source: null,
			isMarkedActive: true,
			isRestartPending: true,
			optionalDependencies: [],
		});
	});

	test.each([
		{
			state: "active",
			case: "is marked active in a matching version",
			dependency: { plugin: "acme/notes", range: "^1.0.0" },
		},
		{
			state: "inactive",
			case: "is installed but not marked active",
			dependency: { plugin: "acme/weather", range: "^2.0.0" },
		},
		{
			state: "not_installed",
			case: "is not installed",
			dependency: { plugin: "acme/radar", range: "^1.0.0" },
		},
		{
			state: "version_mismatch",
			case: "is marked active in a version outside the range",
			dependency: { plugin: "acme/notes", range: "^2.0.0" },
		},
	])(
		"succeeds and names an optional dependency that $case as $state",
		async ({ state, dependency }) => {
			const harness = await startInstance();
			await install(harness, {
				...forecast({}),
				optional: { [dependency.plugin]: dependency.range },
			});

			const output = await succeeded(
				call(harness, ADMIN, "core.activatePlugin", {
					plugin: "acme/forecast",
				}),
			);

			expect({
				output,
				isMarkedActive: await isMarkedActive(harness, "acme/forecast"),
			}).toEqual({
				output: expect.objectContaining({
					optionalDependencies: [{ ...dependency, state }],
				}),
				isMarkedActive: true,
			});
		},
	);

	test("names its optional dependencies in the order of their plugin IDs, apart from the plugins it requires", async () => {
		const harness = await startInstance();
		await install(harness, {
			...forecast({ "acme/notes": "^1.0.0" }),
			optional: { "acme/weather": "^2.0.0", "acme/board": "^1.0.0" },
		});

		const output = await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/forecast" }),
		);

		expect(output).toMatchObject({
			optionalDependencies: [
				{ plugin: "acme/board", range: "^1.0.0", state: "active" },
				{ plugin: "acme/weather", range: "^2.0.0", state: "inactive" },
			],
		});
	});

	test.each([
		{
			case: "is not marked active",
			requires: { "acme/weather": "^2.0.0" },
			named: '"acme/weather"',
		},
		{
			case: "is not installed",
			requires: { "acme/radar": "^1.0.0" },
			named: '"acme/radar"',
		},
		{
			case: "is active in a version outside the range",
			requires: { "acme/notes": "^2.0.0" },
			named: '"acme/notes"',
		},
		{
			case: "is the plugin itself",
			requires: { "acme/forecast": "^1.0.0" },
			named: '"acme/forecast" (^1.0.0) is the plugin itself',
		},
	])(
		"that was not loaded is rejected while a plugin it requires $case, naming it",
		async ({ requires, named }) => {
			const harness = await startInstance();
			await install(harness, forecast(requires));

			const result = await call(harness, ADMIN, "core.activatePlugin", {
				plugin: "acme/forecast",
			});

			expect(result).toMatchObject({
				ok: false,
				failure: {
					code: "core.plugin_requirements_unmet",
					detail: expect.stringContaining(named),
				},
			});
			expect(await isMarkedActive(harness, "acme/forecast")).toBe(false);
		},
	);

	test("that was not loaded succeeds once the plugins it requires are marked active", async () => {
		const harness = await startInstance();
		await install(harness, forecast({ "acme/weather": "^2.0.0" }));
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/forecast" }),
		);

		expect(output).toMatchObject({
			plugin: "acme/forecast",
			isMarkedActive: true,
		});
	});

	test("that was deactivated since the start withdraws the pending restart", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/kanban" }),
		);

		expect(output).toMatchObject({
			isMarkedActive: true,
			isRestartPending: false,
		});
	});

	test("serializes activating a plugin with removing its source without deadlocking", async () => {
		const { harness, sourceUrl } = await startWithInstalledFromSource();
		await harness.sql`
			CREATE FUNCTION pause_after_marking_plugin() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN PERFORM pg_advisory_xact_lock(77127); RETURN NEW; END $$`;
		await harness.sql`
			CREATE TRIGGER pause_after_marking_plugin AFTER UPDATE ON core.plugins FOR EACH ROW
			WHEN (NEW.active IS DISTINCT FROM OLD.active)
			EXECUTE FUNCTION pause_after_marking_plugin()`;
		const blocker = await holdAdvisoryLock(harness.databaseUrl, 77127);
		let activated: unknown;
		let removed: unknown;
		try {
			const activating = call(harness, ADMIN, "core.activatePlugin", {
				plugin: ATLAS,
			});
			const activatingPid = await untilBlockedBy(
				harness.sql,
				blocker.pid,
				activating,
			);
			const removing = call(harness, ADMIN, "core.removeSource", {
				publisher: "globex",
			});
			await untilBlockedBy(harness.sql, activatingPid, removing);
			await blocker.release();
			[activated, removed] = await Promise.all([
				succeeded(activating),
				succeeded(removing),
			]);
		} finally {
			await blocker.release();
		}

		expect(activated).toEqual({
			plugin: ATLAS,
			version: "1.0.0",
			digest: ATLAS_DIGEST,
			source: { publisher: "globex", url: sourceUrl },
			isMarkedActive: true,
			isRestartPending: true,
			optionalDependencies: [],
		});
		expect(removed).toEqual({ publisher: "globex", url: sourceUrl });
		const { entries } = listedAuditEntries.parse(await auditEntries(harness));
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					operation: "core.activatePlugin",
					actor: ADMIN,
					result: "succeeded",
					plugin: { plugin: ATLAS, version: "1.0.0", digest: ATLAS_DIGEST },
					source: { publisher: "globex", url: sourceUrl },
				}),
				expect.objectContaining({
					operation: "core.removeSource",
					actor: ADMIN,
					result: "succeeded",
					source: { publisher: "globex", url: sourceUrl },
				}),
			]),
		);
	});
});

describe.each([
	{
		operation: "core.activatePlugin",
		plugin: "acme/weather",
		version: "2.1.0",
		digest: WEATHER_DIGEST,
		wasActive: false,
		builtInPlugin: WORKBENCH_REFERENCE,
		builtInDigest: WORKBENCH_REFERENCE_DIGEST,
	},
	{
		operation: "core.deactivatePlugin",
		plugin: "acme/kanban",
		version: "1.0.0",
		digest: KANBAN_DIGEST,
		wasActive: true,
		builtInPlugin: WORKBENCH_DEFAULT_LAYOUT,
		builtInDigest: WORKBENCH_DEFAULT_LAYOUT_DIGEST,
	},
])(
	"$operation",
	({ operation, plugin, wasActive, builtInPlugin, builtInDigest }) => {
		test("fails with plugin_not_installed for a plugin that is not installed", async () => {
			const harness = await startInstance();

			const result = await call(harness, ADMIN, operation, {
				plugin: "acme/missing",
			});

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "core.plugin_not_installed" },
			});
		});

		test("is denied to an actor who is not an instance admin", async () => {
			const harness = await startInstance();

			const result = await call(harness, ALICE, operation, { plugin });

			expect(result).toMatchObject({
				ok: false,
				failure: { code: "not_instance_admin" },
			});
			expect(await isMarkedActive(harness, plugin)).toBe(wasActive);
			expect(await auditEntries(harness)).toMatchObject({
				entries: [{ operation, actor: ALICE, result: "denied" }],
			});
		});

		test("records an audit entry naming the plugin, its version and digest, without a source for a built-in plugin", async () => {
			const { harness } = await startWithInstalledFromSource();

			const output = await succeeded(
				call(harness, ADMIN, operation, { plugin: builtInPlugin }),
			);

			expect(output).toMatchObject({
				plugin: builtInPlugin,
				version: "1.0.0",
				digest: builtInDigest,
				source: null,
			});
			const { entries } = listedAuditEntries.parse(await auditEntries(harness));
			expect(entries[0]).toMatchObject({
				operation,
				actor: ADMIN,
				result: "succeeded",
				plugin: {
					plugin: builtInPlugin,
					version: "1.0.0",
					digest: builtInDigest,
				},
			});
			expect(entries[0]).not.toHaveProperty("source");
		});

		test("answers with the source and records an audit entry naming plugin and source", async () => {
			const { harness, sourceUrl } = await startWithInstalledFromSource();
			if (operation === "core.deactivatePlugin")
				await succeeded(
					call(harness, ADMIN, "core.activatePlugin", { plugin: ATLAS }),
				);

			const output = await succeeded(
				call(harness, ADMIN, operation, { plugin: ATLAS }),
			);

			expect(output).toMatchObject({
				plugin: ATLAS,
				version: "1.0.0",
				digest: ATLAS_DIGEST,
				source: { publisher: "globex", url: sourceUrl },
			});
			const { entries } = listedAuditEntries.parse(await auditEntries(harness));
			expect(entries[0]).toMatchObject({
				operation,
				actor: ADMIN,
				result: "succeeded",
				plugin: { plugin: ATLAS, version: "1.0.0", digest: ATLAS_DIGEST },
				source: { publisher: "globex", url: sourceUrl },
			});
		});

		test("answers with null source and omits source in the audit entry once its source is removed", async () => {
			const { harness } = await startWithInstalledFromSource();
			if (operation === "core.deactivatePlugin")
				await succeeded(
					call(harness, ADMIN, "core.activatePlugin", { plugin: ATLAS }),
				);
			await succeeded(
				call(harness, ADMIN, "core.removeSource", { publisher: "globex" }),
			);

			const output = await succeeded(
				call(harness, ADMIN, operation, { plugin: ATLAS }),
			);

			expect(output).toMatchObject({
				plugin: ATLAS,
				version: "1.0.0",
				digest: ATLAS_DIGEST,
				source: null,
			});
			const { entries } = listedAuditEntries.parse(await auditEntries(harness));
			expect(entries[0]).toMatchObject({
				operation,
				actor: ADMIN,
				result: "succeeded",
				plugin: { plugin: ATLAS, version: "1.0.0", digest: ATLAS_DIGEST },
			});
			expect(entries[0]).not.toHaveProperty("source");
		});
	},
);

describe("restarting the instance", () => {
	test("requests one restart once the call has committed", async () => {
		const harness = await startInstance();

		await succeeded(call(harness, ADMIN, "core.restartInstance", {}));

		expect(harness.restartsRequested()).toBe(1);
	});

	test("that is rolled back requests no restart", async () => {
		const harness = await startInstance();
		await harness.sql`
			CREATE FUNCTION refuse_restart_audit_entry() RETURNS trigger LANGUAGE plpgsql
			AS $$ BEGIN RAISE EXCEPTION 'restart audit entries are refused'; END $$`;
		await harness.sql`
			CREATE TRIGGER refuse_restart_audit_entry BEFORE INSERT ON core.audit_entries FOR EACH ROW
			WHEN (NEW.operation = 'core.restartInstance' AND NEW.result = 'succeeded')
			EXECUTE FUNCTION refuse_restart_audit_entry()`;

		const result = await call(harness, ADMIN, "core.restartInstance", {});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "internal_error" },
		});
		expect(harness.restartsRequested()).toBe(0);
	});

	test("is denied to an actor who is not an instance admin, without a restart", async () => {
		const harness = await startInstance();

		const result = await call(harness, ALICE, "core.restartInstance", {});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(harness.restartsRequested()).toBe(0);
		expect(await auditEntries(harness)).toMatchObject({
			entries: [
				{ operation: "core.restartInstance", actor: ALICE, result: "denied" },
			],
		});
	});

	test("records an audit entry naming the admin who restarted", async () => {
		const harness = await startInstance();
		await succeeded(call(harness, ADMIN, "core.restartInstance", {}));

		const entries = await auditEntries(harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation: "core.restartInstance",
					actor: ADMIN,
					result: "succeeded",
				},
			],
		});
	});
});

describe("listing the installed plugins", () => {
	test("names each with publisher, name, version and state, by plugin ID", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(output).toEqual({
			isRestartPending: false,
			plugins: [
				{
					plugin: "acme/board",
					publisher: "acme",
					name: "board",
					version: "1.0.0",
					isMarkedActive: true,
					isLoaded: true,
					isRestartPending: false,
					loadFailure: null,
					hasNoMoreUpdates: false,
					availableUpdate: null,
					downgrades: [],
				},
				{
					plugin: "acme/kanban",
					publisher: "acme",
					name: "kanban",
					version: "1.0.0",
					isMarkedActive: true,
					isLoaded: true,
					isRestartPending: false,
					loadFailure: null,
					hasNoMoreUpdates: false,
					availableUpdate: null,
					downgrades: [],
				},
				{
					plugin: "acme/notes",
					publisher: "acme",
					name: "notes",
					version: "1.0.0",
					isMarkedActive: true,
					isLoaded: true,
					isRestartPending: false,
					loadFailure: null,
					hasNoMoreUpdates: false,
					availableUpdate: null,
					downgrades: [],
				},
				{
					plugin: "acme/weather",
					publisher: "acme",
					name: "weather",
					version: "2.1.0",
					isMarkedActive: false,
					isLoaded: false,
					isRestartPending: false,
					loadFailure: null,
					hasNoMoreUpdates: false,
					availableUpdate: null,
					downgrades: [],
				},
			],
		});
	});

	test("reports a plugin that the kernel rejected at the start as not loaded with its load failure, without a pending restart", async () => {
		const harness = await startInstance(INSTANCE_REJECTING_GALLERY);

		const output = await succeeded(
			call(harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(output).toMatchObject({
			isRestartPending: false,
			plugins: [
				{ plugin: "acme/board" },
				{
					plugin: "acme/gallery",
					isMarkedActive: true,
					isLoaded: false,
					isRestartPending: false,
					loadFailure: { reason: "missing_dependency" },
				},
				{ plugin: "acme/kanban" },
				{ plugin: "acme/notes" },
				{ plugin: "acme/weather" },
			],
		});
	});

	test("reports the restart that a deactivated plugin waits for", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(output).toMatchObject({
			isRestartPending: true,
			plugins: [
				{ plugin: "acme/board", isRestartPending: false },
				{
					plugin: "acme/kanban",
					isMarkedActive: false,
					isLoaded: true,
					isRestartPending: true,
				},
				{ plugin: "acme/notes", isRestartPending: false },
				{ plugin: "acme/weather", isRestartPending: false },
			],
		});
	});

	test("reports the restart that an activated plugin waits for", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.listInstalledPlugins", {}),
		);

		expect(output).toMatchObject({
			isRestartPending: true,
			plugins: [
				{ plugin: "acme/board" },
				{ plugin: "acme/kanban" },
				{ plugin: "acme/notes" },
				{
					plugin: "acme/weather",
					isMarkedActive: true,
					isLoaded: false,
					isRestartPending: true,
				},
			],
		});
	});

	test("is denied to an actor who is not an instance admin", async () => {
		const harness = await startInstance();

		const result = await call(harness, ALICE, "core.listInstalledPlugins", {});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(await auditEntries(harness)).toMatchObject({
			entries: [
				{
					operation: "core.listInstalledPlugins",
					actor: ALICE,
					result: "denied",
				},
			],
		});
	});
});

describe("the restart status of the instance", () => {
	test("has nothing pending right after the start", async () => {
		const harness = await startInstance();

		const output = await succeeded(
			call(harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(output).toEqual({ isRestartPending: false, pendingPlugins: [] });
	});

	test("lists a loaded plugin once it is deactivated", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(output).toEqual({
			isRestartPending: true,
			pendingPlugins: [{ plugin: "acme/kanban", isMarkedActive: false }],
		});
	});

	test("has nothing pending once a deactivated loaded plugin is activated again", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/kanban" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(output).toEqual({ isRestartPending: false, pendingPlugins: [] });
	});

	test("lists a plugin that is not loaded once it is activated", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(output).toEqual({
			isRestartPending: true,
			pendingPlugins: [{ plugin: "acme/weather", isMarkedActive: true }],
		});
	});

	test("lists every pending plugin sorted by plugin ID", async () => {
		const harness = await startInstance();
		await succeeded(
			call(harness, ADMIN, "core.activatePlugin", { plugin: "acme/weather" }),
		);
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/kanban" }),
		);
		await succeeded(
			call(harness, ADMIN, "core.deactivatePlugin", { plugin: "acme/board" }),
		);

		const output = await succeeded(
			call(harness, ADMIN, "core.getRestartStatus", {}),
		);

		expect(output).toEqual({
			isRestartPending: true,
			pendingPlugins: [
				{ plugin: "acme/board", isMarkedActive: false },
				{ plugin: "acme/kanban", isMarkedActive: false },
				{ plugin: "acme/weather", isMarkedActive: true },
			],
		});
	});

	test("is denied to an actor who is not an instance admin", async () => {
		const harness = await startInstance();

		const result = await call(harness, ALICE, "core.getRestartStatus", {});

		expect(result).toMatchObject({
			ok: false,
			failure: { code: "not_instance_admin" },
		});
		expect(await auditEntries(harness)).toMatchObject({
			entries: [
				{ operation: "core.getRestartStatus", actor: ALICE, result: "denied" },
			],
		});
	});
});

const RESTART_ANNOUNCED = defineEvent({
	plugin: "acme/upkeep",
	name: "RestartAnnounced",
	version: 1,
	payload: z.object({}),
});

const UPKEEP_SERVICE_ACCOUNT: Actor = {
	kind: "service_account",
	id: actorId("00000000-0000-4000-9000-000000000001"),
};

const INSTANCE_INVOCATION: OperationInvocation = JSON.parse(
	'{"workspace":null,"input":{}}',
);

function upkeep(afterAskingToRestart: () => Promise<void>): PluginPackage {
	const askToRestart = async (ctx: {
		readonly invoke: OperationInvoker["invoke"];
	}) => {
		await ctx.invoke("core.restartInstance", INSTANCE_INVOCATION);
		await afterAskingToRestart();
	};
	const restartLater = defineJob({
		name: "restartLater",
		payload: z.object({}),
		maxAttempts: 3,
		run: (_job, ctx) => askToRestart(ctx),
	});
	const scheduleRestart = defineOperation({
		name: "scheduleRestart",
		kind: "mutation",
		target: "workspace",
		right: "acme/upkeep.restart.schedule",
		input: z.object({}),
		output: z.object({}),
		execute: async (_input, ctx) => {
			await ctx.enqueue(restartLater, {});
			return {};
		},
	});
	const announceRestart = defineOperation({
		...scheduleRestart,
		name: "announceRestart",
		execute: async (_input, ctx) => {
			await ctx.publish(RESTART_ANNOUNCED, {});
			return {};
		},
	});
	return {
		packageName: "@acme/plugin-upkeep",
		pluginId: "acme/upkeep",
		version: "1.0.0",
		loadDefinition: async () =>
			definePlugin({
				manifest: {
					name: "acme/upkeep",
					capabilities: [eventSubscriptionCapability(RESTART_ANNOUNCED)],
				},
				rights: [
					{ name: "acme/upkeep.restart.schedule", defaultRoles: ["owner"] },
				],
				operations: [scheduleRestart, announceRestart],
				events: [RESTART_ANNOUNCED],
				jobs: [restartLater],
				subscriptions: [
					defineEventSubscription({
						event: RESTART_ANNOUNCED,
						handle: (_event, ctx) => askToRestart(ctx),
					}),
				],
			}),
	};
}

type Upkept = {
	readonly harness: OperationHarness;
	readonly workspace: string;
};

async function startUpkeep(
	afterAskingToRestart: () => Promise<void>,
): Promise<Upkept> {
	const harness = await startOperationHarness({
		plugins: [upkeep(afterAskingToRestart)],
		instanceAdmins: [ALICE, UPKEEP_SERVICE_ACCOUNT],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	const workspace = await harness.createWorkspace("Alpha", [
		{ actor: ALICE, role: "owner" },
	]);
	return { harness, workspace };
}

function callUpkeep(
	{ harness, workspace }: Upkept,
	operation: "scheduleRestart" | "announceRestart",
): Promise<unknown> {
	return succeeded(
		harness.call({
			actor: ALICE,
			workspace,
			operation: `acme/upkeep.${operation}`,
			input: {},
		}),
	);
}

async function failing(): Promise<void> {
	throw new Error("the hook broke after asking to restart");
}

describe("restarting the instance from a job", () => {
	test("requests one restart once the job has completed, not while it runs", async () => {
		const asked = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const upkept = await startUpkeep(async () => {
			asked.resolve();
			await finish.promise;
		});
		await callUpkeep(upkept, "scheduleRestart");

		const running = upkept.harness.runJobs();
		await asked.promise;
		const requestedWhileRunning = upkept.harness.restartsRequested();
		finish.resolve();
		await running;

		expect(requestedWhileRunning).toBe(0);
		expect(upkept.harness.restartsRequested()).toBe(1);
	});

	test("requests no restart when the job fails after asking for it", async () => {
		const upkept = await startUpkeep(failing);
		await callUpkeep(upkept, "scheduleRestart");

		await upkept.harness.runJobs();

		expect(upkept.harness.restartsRequested()).toBe(0);
	});
});

describe("restarting the instance from an event handler", () => {
	test("requests one restart once the event is delivered, not while the handler runs", async () => {
		const asked = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const upkept = await startUpkeep(async () => {
			asked.resolve();
			await finish.promise;
		});
		await callUpkeep(upkept, "announceRestart");

		const delivering = upkept.harness.deliverEvents();
		await asked.promise;
		const requestedWhileHandling = upkept.harness.restartsRequested();
		finish.resolve();
		await delivering;

		expect(requestedWhileHandling).toBe(0);
		expect(upkept.harness.restartsRequested()).toBe(1);
	});

	test("requests no restart when the handler fails after asking for it", async () => {
		const upkept = await startUpkeep(failing);
		await callUpkeep(upkept, "announceRestart");

		await upkept.harness.deliverEvents();

		expect(upkept.harness.restartsRequested()).toBe(0);
	});
});
