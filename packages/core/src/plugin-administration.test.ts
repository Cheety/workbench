import { afterEach, describe, expect, test } from "bun:test";
import { type Actor, definePlugin } from "@workbench/sdk";
import { z } from "zod";
import type { ArtifactDescription } from "./artifact-format.ts";
import {
	type OperationHarness,
	type OperationResult,
	type PluginPackage,
	startOperationHarness,
} from "./testing/operation-harness.ts";
import { tarball } from "./testing/tarballs.ts";

const ADMIN: Actor = { kind: "service_account", id: "admin" };

const ALICE: Actor = {
	kind: "user",
	id: "00000000-0000-4000-9000-00000000a11c",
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

const NOTES_DIGEST = "a".repeat(64);

const BOARD_DIGEST = "b".repeat(64);

const KANBAN_DIGEST = "c".repeat(64);

const WEATHER_DIGEST = "d".repeat(64);

const FORECAST_DIGEST = "e".repeat(64);

const INSTALLED_AT = new Date("2026-01-01T00:00:00.000Z");

type InstalledPlugin = {
	readonly id: string;
	readonly version: string;
	readonly digest: string;
	readonly isMarkedActive: boolean;
	readonly requires: Readonly<Record<string, string>> | "not_described";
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
}: InstalledPlugin): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin: id,
		version,
		essential: false,
		...(requires === "not_described" ? {} : { requires }),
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

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.stop();
});

async function startInstance(): Promise<OperationHarness> {
	const harness = await startOperationHarness({
		plugins: [NOTES, BOARD, KANBAN],
		instanceAdmins: [ADMIN],
	});
	harnesses.push(harness);
	await harness.createUser({ id: ALICE.id, name: "alice" });
	for (const plugin of INSTALLED) await install(harness, plugin);
	return harness;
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

async function auditEntries(harness: OperationHarness): Promise<unknown> {
	return succeeded(
		call(harness, ADMIN, "core.listInstanceAuditEntries", {
			limit: 10,
			cursor: null,
		}),
	);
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
			isMarkedActive: true,
			isRestartPending: true,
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
});

describe.each([
	{
		operation: "core.activatePlugin",
		plugin: "acme/weather",
		version: "2.1.0",
		digest: WEATHER_DIGEST,
		wasActive: false,
	},
	{
		operation: "core.deactivatePlugin",
		plugin: "acme/kanban",
		version: "1.0.0",
		digest: KANBAN_DIGEST,
		wasActive: true,
	},
])("$operation", ({ operation, plugin, version, digest, wasActive }) => {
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

	test("records an audit entry naming the plugin, its version and digest", async () => {
		const harness = await startInstance();
		await succeeded(call(harness, ADMIN, operation, { plugin }));

		const entries = await auditEntries(harness);

		expect(entries).toMatchObject({
			entries: [
				{
					operation,
					actor: ADMIN,
					result: "succeeded",
					plugin: { plugin, version, digest },
				},
			],
		});
	});
});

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
