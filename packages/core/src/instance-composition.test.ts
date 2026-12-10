import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import {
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
import { NO_REGISTRATIONS } from "./plugin-registrations.ts";
import { NO_SERVICES } from "./service-registry.ts";
import { NO_SETTINGS } from "./settings.ts";
import {
	FAKE_OIDC_CLIENT_ID,
	FAKE_OIDC_CLIENT_SECRET,
	FAKE_OIDC_ISSUER,
	startFakeOidcProvider,
} from "./testing/fake-oidc-provider.ts";
import { OFFLINE_SOURCE_FETCH } from "./testing/fake-source.ts";
import { manualTimer } from "./testing/manual-timer.ts";
import { PostgresGate } from "./testing/postgres.ts";
import { type LogEntry, recordingLogger } from "./testing/recording-logger.ts";
import { testSecretsKey } from "./testing/secrets-key.ts";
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
