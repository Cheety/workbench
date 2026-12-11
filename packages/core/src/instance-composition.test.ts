import { afterEach, describe, expect, test } from "bun:test";
import { type Actor, actorId } from "@workbench/sdk";
import { SQL } from "bun";
import type { ArtifactDescription } from "./artifact-format.ts";
import {
	loadConfig,
	OIDC_CALLBACK_PATH,
	OIDC_LOGIN_PATH,
	type OidcConfig,
	Secret,
} from "./config.ts";
import { NO_CONTRIBUTIONS } from "./contribution-registry.ts";
import { coreOperations } from "./core-operations.ts";
import { registerEvents } from "./event-registry.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { answerApiRequest, type HttpApi } from "./http-api.ts";
import {
	type ComposedInstance,
	composeInstance,
} from "./instance-composition.ts";
import { registerJobs } from "./job-registry.ts";
import { NO_LINK_TYPES } from "./link-types.ts";
import type { Logger } from "./logger.ts";
import type { OidcFetch } from "./oidc-provider.ts";
import { registerOperations } from "./operation-registry.ts";
import { NO_OVERRIDES } from "./overrides.ts";
import { NO_ATTEMPTED_PLUGINS } from "./plugin-administration.ts";
import { sha256Of } from "./plugin-artifacts.ts";
import { NO_REGISTRATIONS } from "./plugin-registrations.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { NO_SERVICES } from "./service-registry.ts";
import { NO_SETTINGS } from "./settings.ts";
import {
	FAKE_OIDC_CLIENT_ID,
	FAKE_OIDC_CLIENT_SECRET,
	FAKE_OIDC_ISSUER,
	startFakeOidcProvider,
} from "./testing/fake-oidc-provider.ts";
import {
	OFFLINE_SOURCE_FETCH,
	startFakeSource,
} from "./testing/fake-source.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import { createFreshDatabase, PostgresGate } from "./testing/postgres.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";
import {
	countingRandomBytes as sharedCountingRandomBytes,
	TEST_SECRETS_KEY,
	testSecretsKey,
} from "./testing/secrets-key.ts";
import { tarball } from "./testing/tarballs.ts";
import { WORKBENCH_VERSION } from "./workbench-version.ts";
import { EVERY_JOB } from "./worker-jobs.ts";

const NOW = new Date("2026-11-27T09:00:00.000Z");

const INSTANCE_URL = "https://workbench.example";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function unreachablePostgres(): {
	readonly sql: SQL;
	readonly cancellation: SQL;
} {
	const gate = PostgresGate.create();
	gate.refuse();
	const sql = new SQL(gate.url, { max: 1, connectionTimeout: 1 });
	const cancellation = new SQL(gate.url, { max: 1, connectionTimeout: 1 });
	cleanups.push(async () => {
		await cancellation.close();
		await sql.close();
		gate.close();
	});
	return { sql, cancellation };
}

type Composition = {
	readonly setTimer: SetTimer;
	readonly oidc: OidcConfig | null;
	readonly oidcFetch: OidcFetch;
};

function countingRandomBytes(): (length: number) => Uint8Array {
	let draws = 0;
	return (length) => {
		draws += 1;
		return new Uint8Array(length).fill(draws);
	};
}

async function composedWithoutPostgres(composition: Composition): Promise<{
	readonly api: HttpApi;
	readonly logger: Logger;
	readonly entries: LogEntry[];
}> {
	const { sql, cancellation } = unreachablePostgres();
	const { logger, entries } = recordingLogger();
	const composed: ComposedInstance = await composeInstance({
		sql,
		cancellation,
		instance: {
			operations: registerOperations(
				coreOperations({
					settings: NO_SETTINGS,
					linkTypes: NO_LINK_TYPES,
					overrides: NO_OVERRIDES,
					registrations: NO_REGISTRATIONS,
					attempted: NO_ATTEMPTED_PLUGINS,
					workbenchVersion: WORKBENCH_VERSION,
				}),
			),
			settings: NO_SETTINGS,
			services: NO_SERVICES,
			contributions: NO_CONTRIBUTIONS,
			events: registerEvents({ active: [], notActive: [] }),
			jobs: registerJobs([], []),
			hasCoreSchema: () => true,
			activePlugins: () => [],
		},
		config: {
			pluginHookTimeoutMs: 10_000,
			pluginArtifactMaxBytes: 32 * 1024 * 1024,
			secretsKey: testSecretsKey(),
			instanceAdmins: [],
			oidc: composition.oidc,
			jobShare: EVERY_JOB,
		},
		now: () => NOW,
		newId: () => "00000000-0000-4000-a000-000000000001",
		random: () => 0.5,
		randomBytes: countingRandomBytes(),
		oidcFetch: composition.oidcFetch,
		sourceFetch: OFFLINE_SOURCE_FETCH,
		pluginClients: new Map(),
		setTimer: composition.setTimer,
		restartRequested: () => {},
		logger,
	});
	cleanups.push(async () => {
		await composed.eventDelivery.stop();
		await composed.jobQueue.stop();
	});
	return { api: composed.api, logger, entries };
}

describe("an instance whose Postgres does not answer", () => {
	test("tells the operator each second that event delivery and the job queue failed as a whole", async () => {
		const timer = manualTimer();
		const { entries } = await composedWithoutPostgres({
			setTimer: timer.setTimer,
			oidc: null,
			oidcFetch: () => Promise.reject(new Error("no OIDC provider configured")),
		});

		const firstPollFailed = timer.set();
		timer.expire();
		await firstPollFailed;
		const secondPollFailed = timer.set();
		timer.expire();
		await secondPollFailed;

		expect(entries).toHaveLength(2);
		expect(entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: "error",
					message: "event delivery failed",
					error: expect.objectContaining({ name: "PostgresError" }),
				}),
				expect.objectContaining({
					level: "error",
					message: "job queue failed",
					error: expect.objectContaining({ name: "PostgresError" }),
				}),
			]),
		);
		expect(new Set(timer.delaysMs)).toEqual(new Set([1_000]));
		expect(timer.pendingCount()).toBe(2);
	});
});

describe("the logins an instance starts through its OIDC provider", () => {
	test("each carry a state, a nonce and a code challenge of their own", async () => {
		const provider = await startFakeOidcProvider(() => NOW);
		const { api, logger } = await composedWithoutPostgres({
			setTimer: manualTimer().setTimer,
			oidc: {
				issuer: FAKE_OIDC_ISSUER,
				clientId: FAKE_OIDC_CLIENT_ID,
				clientSecret: new Secret(FAKE_OIDC_CLIENT_SECRET),
				redirectUrl: new URL(`${INSTANCE_URL}${OIDC_CALLBACK_PATH}`),
			},
			oidcFetch: provider.fetch,
		});
		const startLogin = () =>
			answerApiRequest(api, {
				request: new Request(`${INSTANCE_URL}${OIDC_LOGIN_PATH}`),
				path: OIDC_LOGIN_PATH,
				correlationId: "request-1",
				logger,
			});

		const logins = [await startLogin(), await startLogin()];

		const checks = logins
			.map((login) => new URL(login.headers.get("Location") ?? ""))
			.flatMap(({ searchParams }) => [
				searchParams.get("state"),
				searchParams.get("nonce"),
				searchParams.get("code_challenge"),
			]);
		expect(logins.map((login) => login.status)).toEqual([303, 303]);
		expect(new Set(checks).size).toBe(6);
	});
});

function artifactWithScript(
	plugin: string,
	serverScript: string,
): Uint8Array<ArrayBuffer> {
	const description: ArtifactDescription = {
		format: 1,
		plugin,
		version: "1.0.0",
		essential: false,
		server: "server/plugin.js",
		migrations: [],
		client: null,
	};
	return tarball([
		{ path: "artifact.json", content: JSON.stringify(description) },
		{ path: "server/plugin.js", content: serverScript },
	]);
}

describe("the artifact size limit of a composed instance", () => {
	test("enforces PLUGIN_ARTIFACT_MAX_BYTES from the instance config in the sources client", async () => {
		const database = await createFreshDatabase();
		cleanups.push(() => database.drop());
		const { logger } = recordingLogger();
		const migrated = await migrateCoreSchema(
			{
				databaseUrl: new Secret(database.url),
				connectionTimeoutMs: 5_000,
				statementTimeoutMs: 10_000,
				logger,
			},
			CORE_MIGRATIONS_DIRECTORY,
			new AbortController().signal,
		);
		expect(migrated).toBe("migrated");

		const fitting = artifactWithScript(
			"acme/fitting",
			'export default { manifest: { name: "acme/fitting" } };\n',
		);
		const randomBytes = Buffer.from(sharedCountingRandomBytes()(4096)).toString(
			"hex",
		);
		const oversized = artifactWithScript(
			"acme/oversized",
			`export default { manifest: { name: "acme/oversized" }, data: "${randomBytes}" };\n`,
		);
		expect(oversized.byteLength).toBeGreaterThan(fitting.byteLength);

		const admin: Actor = {
			kind: "service_account",
			id: actorId("00000000-0000-4000-a000-0000000ad312"),
		};
		const loaded = loadConfig({
			env: {
				DATABASE_URL: database.url,
				SECRETS_KEY: TEST_SECRETS_KEY,
				INSTANCE_ADMIN_SERVICE_ACCOUNTS: admin.id,
				PLUGIN_ARTIFACT_MAX_BYTES: String(fitting.byteLength),
			},
			randomBytes: sharedCountingRandomBytes(),
			readSecretFile: () => {
				throw new Error("no secret files expected");
			},
		});
		if (!loaded.valid)
			throw new Error(`invalid config: ${JSON.stringify(loaded.issues)}`);

		const source = startFakeSource();
		cleanups.push(() => source.stop());
		source.serve("acme-fitting-1.0.0.tar.gz", fitting);
		source.serve("acme-oversized-1.0.0.tar.gz", oversized);
		source.serve(
			"workbench-source.json",
			JSON.stringify({
				format: 1,
				publisher: "acme",
				plugins: [
					{
						id: "acme/fitting",
						version: "1.0.0",
						artifact: {
							url: source.urlOf("acme-fitting-1.0.0.tar.gz").href,
							sha256: sha256Of(fitting),
						},
					},
					{
						id: "acme/oversized",
						version: "1.0.0",
						artifact: {
							url: source.urlOf("acme-oversized-1.0.0.tar.gz").href,
							sha256: sha256Of(oversized),
						},
					},
				],
				signature: null,
			}),
		);

		const pool = new SQL(database.url, { max: 2 });
		cleanups.push(() => pool.close());
		let ids = 0;
		const composed = await composeInstance({
			sql: pool,
			cancellation: database.cancellation,
			instance: {
				operations: registerOperations(
					coreOperations({
						settings: NO_SETTINGS,
						linkTypes: NO_LINK_TYPES,
						overrides: NO_OVERRIDES,
						registrations: NO_REGISTRATIONS,
						attempted: NO_ATTEMPTED_PLUGINS,
						workbenchVersion: WORKBENCH_VERSION,
					}),
				),
				settings: NO_SETTINGS,
				services: NO_SERVICES,
				contributions: NO_CONTRIBUTIONS,
				events: registerEvents({ active: [], notActive: [] }),
				jobs: registerJobs([], []),
				hasCoreSchema: () => true,
				activePlugins: () => [],
			},
			config: loaded.config,
			now: () => NOW,
			newId: () => {
				ids += 1;
				return `00000000-0000-4000-a000-${String(ids).padStart(12, "0")}`;
			},
			random: () => 0.5,
			randomBytes: sharedCountingRandomBytes(),
			oidcFetch: () => Promise.reject(new Error("no OIDC provider configured")),
			sourceFetch: source.fetch,
			pluginClients: new Map(),
			setTimer: manualTimer().setTimer,
			restartRequested: () => {},
			logger,
		});
		cleanups.push(async () => {
			await composed.eventDelivery.stop();
			await composed.jobQueue.stop();
		});

		const call = (operation: string, input: unknown) =>
			composed.api.pipeline.invoke({
				operation,
				actor: admin,
				apiToken: null,
				idempotencyKey: null,
				workspace: null,
				input,
				correlationId: "req-1",
			});

		expect(
			await call("core.addSource", {
				url: source.urlOf("workbench-source.json").href,
			}),
		).toMatchObject({ ok: true });

		expect(
			await call("core.installPlugin", {
				plugin: "acme/fitting",
				version: "1.0.0",
				digest: sha256Of(fitting),
				isFullAccessAcknowledged: true,
			}),
		).toMatchObject({ ok: true });

		expect(
			await call("core.installPlugin", {
				plugin: "acme/oversized",
				version: "1.0.0",
				digest: sha256Of(oversized),
				isFullAccessAcknowledged: true,
			}),
		).toMatchObject({
			ok: false,
			failure: {
				kind: "rejected",
				code: "core.artifact_too_large",
				detail: expect.stringContaining(String(fitting.byteLength)),
			},
		});
	});
});
