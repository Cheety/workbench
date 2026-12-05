import { afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { ScopeList } from "./api-tokens.ts";
import { Secret } from "./config.ts";
import { setSystemTimer } from "./hook-timeout.ts";
import { grantMembership } from "./memberships.ts";
import { MESSAGE_NOTIFICATIONS } from "./realtime.ts";
import {
	createRealtimeHub,
	type RealtimeConnection,
	type RealtimeHub,
	type ServerFrame,
} from "./realtime-hub.ts";
import { roleName } from "./role-name.ts";
import {
	CORE_MIGRATIONS_DIRECTORY,
	migrateCoreSchema,
} from "./schema-migrations.ts";
import { createServiceAccount } from "./service-accounts.ts";
import {
	createFreshDatabase,
	type FreshDatabase,
	PostgresGate,
} from "./testing/postgres.ts";
import { ReceivedFrames } from "./testing/received-frames.ts";
import { recordingLogger } from "./testing/recording-logger.ts";
import { createWorkspace } from "./workspaces.ts";

const WORKSPACE = "00000000-0000-4000-8000-00000000aaaa";

const CHANNEL = "acme/ledger.entries";

const OTHER_CHANNEL = "acme/ledger.totals";

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 100;

const NOW = new Date("2026-11-26T08:00:00.000Z");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type GatedHub = {
	readonly hub: RealtimeHub;
	readonly gate: PostgresGate;
	readonly database: FreshDatabase;
};

async function startGatedHub(): Promise<GatedHub> {
	const { logger } = recordingLogger();
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			lockRetryDelayMs: () => 0,
			setTimer: setSystemTimer,
			logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		new AbortController().signal,
	);
	const gate = PostgresGate.create(database.url);
	gate.forward();
	const sql = new SQL(gate.url, { max: 2 });
	cleanups.push(async () => {
		await sql.close();
		gate.close();
	});
	const hub = createRealtimeHub({ sql, logger });
	cleanups.push(() => hub.stop());
	return { hub, gate, database };
}

async function memberOf(database: FreshDatabase): Promise<string> {
	const { serviceAccountId } = await createServiceAccount(
		database.sql,
		{ name: "agent", validDays: 30 },
		{
			now: () => NOW,
			newId: () => crypto.randomUUID(),
			newToken: () => new Secret("wbt_test-token"),
		},
	);
	await createWorkspace(database.sql, {
		id: WORKSPACE,
		name: "Accounts",
		createdAt: NOW,
	});
	await grantMembership(database.sql, {
		workspace: WORKSPACE,
		actor: { kind: "service_account", id: serviceAccountId },
		role: roleName("viewer"),
		createdAt: NOW,
	});
	return serviceAccountId;
}

describe("the realtime hub", () => {
	test("ends every subscription once its connection to Postgres is back after a break", async () => {
		const { hub, gate, database } = await startGatedHub();
		const member = await memberOf(database);
		const frames: unknown[] = [];
		let frameArrived = () => {};
		const { logger } = recordingLogger();
		const connection = hub.connect(
			{
				actor: { kind: "service_account", id: member },
				workspaces: ScopeList.UNLIMITED,
			},
			(frame) => {
				frames.push(frame);
				frameArrived();
			},
			logger,
		);
		await connection.subscribe(WORKSPACE, CHANNEL);
		const ended = new Promise<void>((resolve) => {
			frameArrived = resolve;
		});

		gate.refuse();
		gate.forward();
		await ended;

		expect(frames).toEqual([
			{ type: "subscribed", workspace: WORKSPACE, channel: CHANNEL },
			{
				type: "ended",
				workspace: WORKSPACE,
				channel: CHANNEL,
				reason: "interrupted",
			},
		]);
	});

	test("refuses the subscriptions beyond the limit of a connection, also while their checks run", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const channels = Array.from(
			{ length: MAX_SUBSCRIPTIONS_PER_CONNECTION + 1 },
			(_, index) => `${CHANNEL}-${index}`,
		);

		await Promise.all(
			channels.map((channel) => connection.subscribe(WORKSPACE, channel)),
		);

		const answers = await Promise.all(channels.map(() => frames.next()));
		expect(answers.filter((frame) => frame.type === "refused")).toEqual([
			{
				type: "refused",
				workspace: WORKSPACE,
				channel: `${CHANNEL}-${MAX_SUBSCRIPTIONS_PER_CONNECTION}`,
				reason: "too_many_subscriptions",
			},
		]);
	});

	test("lets an unsubscribe win over the subscription whose check still runs", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const subscribing = connection.subscribe(WORKSPACE, CHANNEL);
		connection.unsubscribe(WORKSPACE, CHANNEL);
		await subscribing;
		await connection.subscribe(WORKSPACE, OTHER_CHANNEL);

		await database.sql.begin(async (tx) => {
			for (const channel of [CHANNEL, OTHER_CHANNEL])
				await tx`SELECT pg_notify(${MESSAGE_NOTIFICATIONS}, ${JSON.stringify({ workspace: WORKSPACE, channel, payload: { channel } })})`;
		});

		expect([await frames.next(), await frames.next()]).toEqual([
			{ type: "subscribed", workspace: WORKSPACE, channel: OTHER_CHANNEL },
			{
				type: "message",
				workspace: WORKSPACE,
				channel: OTHER_CHANNEL,
				payload: { channel: OTHER_CHANNEL },
			},
		]);
	});
});

function connectAs(
	hub: RealtimeHub,
	serviceAccount: string,
	frames: ReceivedFrames<ServerFrame>,
): RealtimeConnection {
	const { logger } = recordingLogger();
	return hub.connect(
		{
			actor: { kind: "service_account", id: serviceAccount },
			workspaces: ScopeList.UNLIMITED,
		},
		(frame) => frames.receive(frame),
		logger,
	);
}
