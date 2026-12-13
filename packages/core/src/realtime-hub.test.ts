import { afterEach, describe, expect, test } from "bun:test";
import {
	type ActorId,
	type PresenceState,
	type WorkspaceId,
	workspaceId,
} from "@workbench/sdk";
import { SQL } from "bun";
import * as Y from "yjs";
import { z } from "zod";
import { ScopeList } from "./api-tokens.ts";
import {
	type CollabStore,
	collabOf,
	createCollabStore,
	type HeldDocumentState,
} from "./collab-documents.ts";
import { Secret } from "./config.ts";
import { CORE_EVENTS } from "./core-events.ts";
import { registerEvents } from "./event-registry.ts";
import { type SetTimer, setSystemTimer } from "./hook-timeout.ts";
import { grantMembership } from "./memberships.ts";
import { objectRegisterOf } from "./object-register.ts";
import { MESSAGE_NOTIFICATIONS, revokeChannelAccess } from "./realtime.ts";
import type { ServerFrame } from "./realtime-frames.ts";
import { bytesOfBase64 } from "./realtime-frames.ts";
import {
	createRealtimeHub,
	type RealtimeConnection,
	type RealtimeHub,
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
import { statementsIn } from "./transaction-statements.ts";
import { createWorkspace } from "./workspaces.ts";

const WORKSPACE = workspaceId("00000000-0000-4000-8000-00000000aaaa");

const CHANNEL = "acme/ledger.entries";

const ENTRY_RIGHT = "acme/ledger.entry.edit";

const OTHER_CHANNEL = "acme/ledger.totals";

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 100;

const MAX_ACCESS_CHECKS = 3;

const MAX_PRESENCES_PER_OBJECT = 100;

const MAX_PRESENCES_PER_ACTOR_IN_OBJECT = 5;

const MAX_PRESENCE_STATE_BYTES = 512;

const PRESENCE_INTERVAL_MS = 50;

const REVOKED_WORKSPACES = [
	workspaceId("00000000-0000-4000-8000-00000000bbb1"),
	workspaceId("00000000-0000-4000-8000-00000000bbb2"),
	workspaceId("00000000-0000-4000-8000-00000000bbb3"),
];

const OBJECT = {
	plugin: "acme/ledger",
	type: "entry",
	id: "00000000-0000-4000-8000-000000000001",
} as const;

const OTHER_OBJECT = {
	plugin: "acme/ledger",
	type: "entry",
	id: "00000000-0000-4000-8000-000000000002",
} as const;

const INITIAL_PRESENCE = {
	cursor: { offset: 1 },
	selection: { start: 1, end: 1 },
} as const;

const UPDATED_PRESENCE = {
	cursor: { offset: 4 },
	selection: { start: 2, end: 5 },
} as const;

const LATEST_PRESENCE = {
	cursor: { offset: 9 },
	selection: { start: 7, end: 9 },
} as const;

const EMPTY_PRESENCE_BYTES = JSON.stringify({
	cursor: "",
	selection: null,
}).length;

const LARGEST_PRESENCE = {
	cursor: "x".repeat(MAX_PRESENCE_STATE_BYTES - EMPTY_PRESENCE_BYTES),
	selection: null,
} as const;

const OVERSIZED_PRESENCE = {
	cursor: "x".repeat(MAX_PRESENCE_STATE_BYTES - EMPTY_PRESENCE_BYTES + 1),
	selection: null,
} as const;

const MULTIBYTE_OVERSIZED_PRESENCE = {
	cursor: "ä".repeat(300),
	selection: null,
} as const;

const NOW = new Date("2026-11-26T08:00:00.000Z");

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function collabStoreOf(sql: SQL): CollabStore {
	return createCollabStore({
		sql,
		events: registerEvents({ active: [CORE_EVENTS], notActive: [] }),
		startRolesGranting: (right) =>
			right === ENTRY_RIGHT ? new Set(["viewer"]) : new Set(),
		now: () => NOW,
		newId: () => crypto.randomUUID(),
		eventsCommitted: () => {},
	});
}

type GatedHub = {
	readonly hub: RealtimeHub;
	readonly gate: PostgresGate;
	readonly database: FreshDatabase;
};

async function migratedDatabase(): Promise<FreshDatabase> {
	const { logger } = recordingLogger();
	const database = await createFreshDatabase();
	cleanups.push(() => database.drop());
	await migrateCoreSchema(
		{
			databaseUrl: new Secret(database.url),
			connectionTimeoutMs: 10_000,
			statementTimeoutMs: 60_000,
			logger,
		},
		CORE_MIGRATIONS_DIRECTORY,
		new AbortController().signal,
	);
	return database;
}

async function startGatedHub(): Promise<GatedHub> {
	const { logger } = recordingLogger();
	const database = await migratedDatabase();
	const gate = PostgresGate.create(database.url);
	gate.forward();
	const sql = new SQL(gate.url, { max: 2 });
	cleanups.push(async () => {
		await sql.close();
		gate.close();
	});
	const hub = createRealtimeHub({
		sql,
		logger,
		setTimer: setSystemTimer,
		documents: collabStoreOf(sql),
	});
	cleanups.push(() => hub.stop());
	return { hub, gate, database };
}

type ManualTimer = {
	readonly expire: () => void;
	readonly deadlineMs: number;
};

class ManualTimers {
	readonly #pending = new Set<ManualTimer>();
	#nowMs = 0;

	readonly setTimer: SetTimer = (expire, delayMs) => {
		const timer = { expire, deadlineMs: this.#nowMs + delayMs };
		this.#pending.add(timer);
		return () => this.#pending.delete(timer);
	};

	expireAll(): void {
		const due = [...this.#pending];
		this.#pending.clear();
		for (const timer of due) {
			this.#nowMs = Math.max(this.#nowMs, timer.deadlineMs);
			timer.expire();
		}
	}

	advanceBy(ms: number): void {
		const untilMs = this.#nowMs + ms;
		for (;;) {
			const soonest = [...this.#pending]
				.filter((timer) => timer.deadlineMs <= untilMs)
				.sort((a, b) => a.deadlineMs - b.deadlineMs)[0];
			if (soonest === undefined) break;
			this.#pending.delete(soonest);
			this.#nowMs = soonest.deadlineMs;
			soonest.expire();
		}
		this.#nowMs = untilMs;
	}
}

type TimedHub = {
	readonly hub: RealtimeHub;
	readonly timers: ManualTimers;
	readonly member: ActorId;
	readonly database: FreshDatabase;
};

async function startTimedHub(): Promise<TimedHub> {
	const { logger } = recordingLogger();
	const database = await migratedDatabase();
	const member = await memberOf(database, [WORKSPACE]);
	const sql = new SQL(database.url, { max: 2 });
	cleanups.push(() => sql.close());
	const timers = new ManualTimers();
	const hub = createRealtimeHub({
		sql,
		logger,
		setTimer: timers.setTimer,
		documents: collabStoreOf(sql),
	});
	cleanups.push(() => hub.stop());
	return { hub, timers, member, database };
}

function presenceOf(
	member: ActorId,
	states: readonly PresenceState[],
): ServerFrame {
	return {
		type: "presence",
		workspace: WORKSPACE,
		object: OBJECT,
		present: states.map((state) => ({
			actor: { kind: "service_account", id: member },
			...state,
		})),
	};
}

async function memberOf(
	database: FreshDatabase,
	workspaces: readonly WorkspaceId[],
): Promise<ActorId> {
	for (const workspace of workspaces)
		await createWorkspace(database.sql, {
			id: workspace,
			name: "Accounts",
			createdAt: NOW,
		});
	return await joinedMemberOf(database, workspaces);
}

async function joinedMemberOf(
	database: FreshDatabase,
	workspaces: readonly WorkspaceId[],
): Promise<ActorId> {
	return await joinedInRoleOf(database, workspaces, "viewer");
}

async function joinedInRoleOf(
	database: FreshDatabase,
	workspaces: readonly WorkspaceId[],
	role: string,
): Promise<ActorId> {
	const { serviceAccountId } = await createServiceAccount(
		database.sql,
		{ name: "agent", validDays: 30 },
		{
			now: () => NOW,
			newId: () => crypto.randomUUID(),
			newToken: () => new Secret(`wbt_test-${crypto.randomUUID()}`),
		},
	);
	for (const workspace of workspaces)
		await grantMembership(database.sql, {
			workspace,
			actor: { kind: "service_account", id: serviceAccountId },
			role: roleName(role),
			createdAt: NOW,
		});
	return serviceAccountId;
}

function failingSecondListenOnce(sql: SQL): SQL {
	let listens = 0;
	return new Proxy(sql, {
		get(target, property) {
			if (property !== "listen") {
				const value: unknown = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			}
			return (...args: Parameters<SQL["listen"]>) => {
				listens += 1;
				if (listens === 2) return Promise.reject(new Error("listen failed"));
				return target.listen(...args);
			};
		},
	});
}

type HeldLock = {
	readonly backend: number;
	release(): Promise<void>;
};

const backendRow = z.tuple([z.object({ backend: z.number() })]);

type LockedTable = "service_accounts" | "workspaces";

const LOCK_TABLE: Record<LockedTable, (tx: SQL) => Promise<unknown>> = {
	service_accounts: (tx) =>
		tx`LOCK TABLE core.service_accounts IN ACCESS EXCLUSIVE MODE`,
	workspaces: (tx) => tx`LOCK TABLE core.workspaces IN ACCESS EXCLUSIVE MODE`,
};

async function holdLock(sql: SQL, table: LockedTable): Promise<HeldLock> {
	const held = Promise.withResolvers<number>();
	const released = Promise.withResolvers<void>();
	const transaction = sql.begin(async (tx) => {
		await LOCK_TABLE[table](tx);
		const [{ backend }] = backendRow.parse(
			await tx`SELECT pg_backend_pid() AS backend`,
		);
		held.resolve(backend);
		await released.promise;
	});
	transaction.catch((error: unknown) => held.reject(error));
	return {
		backend: await held.promise,
		release: async () => {
			released.resolve();
			await transaction;
		},
	};
}

const blockedRow = z.tuple([z.object({ blocked: z.number() })]);

async function untilBlockingAnotherBackend(
	sql: SQL,
	lock: HeldLock,
	stop: AbortSignal,
): Promise<void> {
	while (!stop.aborted) {
		const [{ blocked }] = blockedRow.parse(
			await sql`
				SELECT count(*)::integer AS blocked FROM pg_stat_activity
				WHERE ${lock.backend}::integer = ANY(pg_blocking_pids(pid))`,
		);
		if (blocked > 0) return;
	}
}

describe("the realtime hub", () => {
	test("ends every subscription once its connection to Postgres is back after a break", async () => {
		const { hub, gate, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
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
		const member = await memberOf(database, [WORKSPACE]);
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

	test("counts the check of a withdrawn subscription against the limit of a connection until it finishes", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const withdrawn: Promise<void>[] = [];
		for (let index = 0; index < MAX_SUBSCRIPTIONS_PER_CONNECTION; index += 1) {
			withdrawn.push(connection.subscribe(WORKSPACE, CHANNEL));
			connection.unsubscribe(WORKSPACE, CHANNEL);
		}
		const beyondLimit = connection.subscribe(WORKSPACE, OTHER_CHANNEL);
		await Promise.all([...withdrawn, beyondLimit]);

		await connection.subscribe(WORKSPACE, OTHER_CHANNEL);

		expect([await frames.next(), await frames.next()]).toEqual([
			{
				type: "refused",
				workspace: WORKSPACE,
				channel: OTHER_CHANNEL,
				reason: "too_many_subscriptions",
			},
			{ type: "subscribed", workspace: WORKSPACE, channel: OTHER_CHANNEL },
		]);
	});

	test("delivers each message once after listening failed halfway", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		const sql = new SQL(database.url, { max: 2 });
		cleanups.push(() => sql.close());
		const { logger } = recordingLogger();
		const hub = createRealtimeHub({
			sql: failingSecondListenOnce(sql),
			logger,
			setTimer: setSystemTimer,
			documents: collabStoreOf(sql),
		});
		cleanups.push(() => hub.stop());
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		await expect(connection.subscribe(WORKSPACE, CHANNEL)).rejects.toThrow(
			"listen failed",
		);
		await connection.subscribe(WORKSPACE, CHANNEL);
		await frames.next();

		for (const payload of ["first", "second"])
			await database.sql`SELECT pg_notify(${MESSAGE_NOTIFICATIONS}, ${JSON.stringify({ workspace: WORKSPACE, channel: CHANNEL, payload })})`;

		expect([await frames.next(), await frames.next()]).toEqual([
			{
				type: "message",
				workspace: WORKSPACE,
				channel: CHANNEL,
				payload: "first",
			},
			{
				type: "message",
				workspace: WORKSPACE,
				channel: CHANNEL,
				payload: "second",
			},
		]);
	});

	test("lets an unsubscribe win over the subscription whose check still runs", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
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

	test("refuses a subscription whose access checks keep being overtaken by revocations", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE, ...REVOKED_WORKSPACES]);
		const sql = new SQL(database.url, { max: 3 });
		cleanups.push(() => sql.close());
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		for (const workspace of REVOKED_WORKSPACES) {
			await connection.subscribe(workspace, CHANNEL);
			await frames.next();
		}
		const never = new AbortController().signal;
		let accounts = await holdLock(sql, "service_accounts");
		const subscribing = connection.subscribe(WORKSPACE, CHANNEL);
		const ended: ServerFrame[] = [];
		for (const workspace of REVOKED_WORKSPACES.slice(0, MAX_ACCESS_CHECKS)) {
			await untilBlockingAnotherBackend(sql, accounts, never);
			await revokeChannelAccess(sql, {
				kind: "membership",
				workspace,
				actor: { kind: "service_account", id: member },
			});
			ended.push(await frames.next());
			const workspaces = await holdLock(sql, "workspaces");
			await accounts.release();
			await untilBlockingAnotherBackend(sql, workspaces, never);
			accounts = await holdLock(sql, "service_accounts");
			await workspaces.release();
		}
		const stop = new AbortController();

		const first = await Promise.race([
			subscribing.then(() => "answered" as const),
			untilBlockingAnotherBackend(sql, accounts, stop.signal).then(
				() => "checked again" as const,
			),
		]);
		stop.abort();
		await accounts.release();
		await subscribing;

		expect([first, ended.length, await frames.next()]).toEqual([
			"answered",
			MAX_ACCESS_CHECKS,
			{
				type: "refused",
				workspace: WORKSPACE,
				channel: CHANNEL,
				reason: "access_check_overtaken",
			},
		]);
	});
});

describe("presence in the realtime hub", () => {
	test("ends every presence once its connection to Postgres is back after a break", async () => {
		const { hub, gate, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		await connection.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		expect(await frames.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: member },
					...INITIAL_PRESENCE,
				},
			],
		});

		gate.refuse();
		gate.forward();

		expect(await frames.next()).toEqual({
			type: "presence_ended",
			workspace: WORKSPACE,
			object: OBJECT,
			reason: "interrupted",
		});
	});

	test("refuses presences beyond the limit of a connection, also while their checks run", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const objects = Array.from(
			{ length: MAX_SUBSCRIPTIONS_PER_CONNECTION + 1 },
			(_, index) => ({
				plugin: "acme/ledger",
				type: "entry",
				id: `entry-${index}`,
			}),
		);

		await Promise.all(
			objects.map((object) =>
				connection.enter(WORKSPACE, object, INITIAL_PRESENCE),
			),
		);

		const answers = await Promise.all(objects.map(() => frames.next()));
		expect(
			answers.filter((frame) => frame.type === "presence_refused"),
		).toEqual([
			{
				type: "presence_refused",
				workspace: WORKSPACE,
				object: {
					plugin: "acme/ledger",
					type: "entry",
					id: `entry-${MAX_SUBSCRIPTIONS_PER_CONNECTION}`,
				},
				reason: "too_many_presences",
			},
		]);
	});

	test("counts the check of a withdrawn presence against the limit of a connection until it finishes", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const withdrawn: Promise<void>[] = [];
		for (let index = 0; index < MAX_SUBSCRIPTIONS_PER_CONNECTION; index += 1) {
			withdrawn.push(connection.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE));
			connection.leave(WORKSPACE, OBJECT);
		}
		const beyondLimit = connection.enter(
			WORKSPACE,
			OTHER_OBJECT,
			INITIAL_PRESENCE,
		);
		await Promise.all([...withdrawn, beyondLimit]);

		await connection.enter(WORKSPACE, OTHER_OBJECT, INITIAL_PRESENCE);

		expect([await frames.next(), await frames.next()]).toEqual([
			{
				type: "presence_refused",
				workspace: WORKSPACE,
				object: OTHER_OBJECT,
				reason: "too_many_presences",
			},
			{
				type: "presence",
				workspace: WORKSPACE,
				object: OTHER_OBJECT,
				present: [
					{
						actor: { kind: "service_account", id: member },
						...INITIAL_PRESENCE,
					},
				],
			},
		]);
	});

	test("lets a leave win over the enter whose check still runs", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		const entering = connection.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		connection.leave(WORKSPACE, OBJECT);
		await entering;

		await connection.enter(WORKSPACE, OTHER_OBJECT, INITIAL_PRESENCE);

		expect(await frames.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: OTHER_OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: member },
					...INITIAL_PRESENCE,
				},
			],
		});
	});

	test("publishes the latest cursor and selection updated while the enter check runs", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE]);
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);

		const entering = connection.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		const updating = connection.enter(WORKSPACE, OBJECT, UPDATED_PRESENCE);
		await Promise.all([entering, updating]);

		expect(await frames.next()).toEqual({
			type: "presence",
			workspace: WORKSPACE,
			object: OBJECT,
			present: [
				{
					actor: { kind: "service_account", id: member },
					...UPDATED_PRESENCE,
				},
			],
		});
	});

	test("refuses a presence whose access checks keep being overtaken by revocations", async () => {
		const { hub, database } = await startGatedHub();
		const member = await memberOf(database, [WORKSPACE, ...REVOKED_WORKSPACES]);
		const sql = new SQL(database.url, { max: 3 });
		cleanups.push(() => sql.close());
		const frames = new ReceivedFrames<ServerFrame>();
		const connection = connectAs(hub, member, frames);
		for (const workspace of REVOKED_WORKSPACES) {
			await connection.enter(workspace, OBJECT, INITIAL_PRESENCE);
			await frames.next();
		}
		const never = new AbortController().signal;
		let accounts = await holdLock(sql, "service_accounts");
		const entering = connection.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		const ended: ServerFrame[] = [];
		for (const workspace of REVOKED_WORKSPACES.slice(0, MAX_ACCESS_CHECKS)) {
			await untilBlockingAnotherBackend(sql, accounts, never);
			await revokeChannelAccess(sql, {
				kind: "membership",
				workspace,
				actor: { kind: "service_account", id: member },
			});
			ended.push(await frames.next());
			const workspaces = await holdLock(sql, "workspaces");
			await accounts.release();
			await untilBlockingAnotherBackend(sql, workspaces, never);
			accounts = await holdLock(sql, "service_accounts");
			await workspaces.release();
		}
		const stop = new AbortController();

		const first = await Promise.race([
			entering.then(() => "answered" as const),
			untilBlockingAnotherBackend(sql, accounts, stop.signal).then(
				() => "checked again" as const,
			),
		]);
		stop.abort();
		await accounts.release();
		await entering;

		expect([first, ended.length, await frames.next()]).toEqual([
			"answered",
			MAX_ACCESS_CHECKS,
			{
				type: "presence_refused",
				workspace: WORKSPACE,
				object: OBJECT,
				reason: "access_check_overtaken",
			},
		]);
	});

	test("lists the latest state of every member to a reader before the interval sends it", async () => {
		const { hub, member } = await startTimedHub();
		const sending = connectRecording(hub, member, []);
		const watching = connectRecording(hub, member, []);
		await sending.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await watching.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await sending.enter(WORKSPACE, OBJECT, UPDATED_PRESENCE);

		const present = hub.presenceIn(WORKSPACE, OBJECT);

		expect(present).toEqual([
			{ actor: { kind: "service_account", id: member }, ...UPDATED_PRESENCE },
			{ actor: { kind: "service_account", id: member }, ...INITIAL_PRESENCE },
		]);
	});

	test("sends each member at most one presence per interval, with the latest state of every member", async () => {
		const { hub, timers, member } = await startTimedHub();
		const sender: ServerFrame[] = [];
		const watcher: ServerFrame[] = [];
		const sending = connectRecording(hub, member, sender);
		const watching = connectRecording(hub, member, watcher);
		await sending.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await watching.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		timers.expireAll();
		timers.expireAll();
		watcher.length = 0;

		for (const state of [UPDATED_PRESENCE, INITIAL_PRESENCE, LATEST_PRESENCE])
			await sending.enter(WORKSPACE, OBJECT, state);
		timers.advanceBy(PRESENCE_INTERVAL_MS - 1);
		const beforeInterval = [...watcher];
		timers.advanceBy(1);

		expect([beforeInterval, watcher]).toEqual([
			[presenceOf(member, [UPDATED_PRESENCE, INITIAL_PRESENCE])],
			[
				presenceOf(member, [UPDATED_PRESENCE, INITIAL_PRESENCE]),
				presenceOf(member, [LATEST_PRESENCE, INITIAL_PRESENCE]),
			],
		]);
	});

	test("sends a pending presence only to the members still present, without the state of a member who left", async () => {
		const { hub, timers, member, database } = await startTimedHub();
		const other = await joinedMemberOf(database, [WORKSPACE]);
		const leaver: ServerFrame[] = [];
		const stayer: ServerFrame[] = [];
		const leaving = connectRecording(hub, member, leaver);
		await leaving.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await connectRecording(hub, other, stayer).enter(
			WORKSPACE,
			OBJECT,
			UPDATED_PRESENCE,
		);
		timers.expireAll();
		await leaving.enter(WORKSPACE, OBJECT, LATEST_PRESENCE);
		leaver.length = 0;
		stayer.length = 0;

		leaving.leave(WORKSPACE, OBJECT);
		timers.expireAll();
		timers.expireAll();

		expect([leaver, stayer]).toEqual([
			[],
			[
				{
					type: "presence",
					workspace: WORKSPACE,
					object: OBJECT,
					present: [
						{
							actor: { kind: "service_account", id: other },
							...UPDATED_PRESENCE,
						},
					],
				},
			],
		]);
	});

	test("sends no pending presence once the hub stopped", async () => {
		const { hub, timers, member } = await startTimedHub();
		const watcher: ServerFrame[] = [];
		await connectRecording(hub, member, []).enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
		);
		await connectRecording(hub, member, watcher).enter(
			WORKSPACE,
			OBJECT,
			UPDATED_PRESENCE,
		);

		await hub.stop();
		timers.advanceBy(PRESENCE_INTERVAL_MS);

		expect(watcher).toEqual([]);
	});

	test("sends no presence when a member leaves after the hub stopped", async () => {
		const { hub, timers, member, database } = await startTimedHub();
		const other = await joinedMemberOf(database, [WORKSPACE]);
		const stayer: ServerFrame[] = [];
		const leaving = connectRecording(hub, member, []);
		await leaving.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await connectRecording(hub, other, stayer).enter(
			WORKSPACE,
			OBJECT,
			UPDATED_PRESENCE,
		);
		timers.expireAll();
		timers.expireAll();
		await hub.stop();
		stayer.length = 0;

		leaving.close();
		timers.advanceBy(PRESENCE_INTERVAL_MS);

		expect(stayer).toEqual([]);
	});

	test("refuses an enter beyond the limit of presences in one object", async () => {
		const { hub, member, database } = await startTimedHub();
		const actors = [member];
		while (
			actors.length * MAX_PRESENCES_PER_ACTOR_IN_OBJECT <
			MAX_PRESENCES_PER_OBJECT
		)
			actors.push(await joinedMemberOf(database, [WORKSPACE]));
		for (const actor of actors)
			for (let i = 0; i < MAX_PRESENCES_PER_ACTOR_IN_OBJECT; i += 1)
				await connectRecording(hub, actor, []).enter(
					WORKSPACE,
					OBJECT,
					INITIAL_PRESENCE,
				);
		const latecomer = await joinedMemberOf(database, [WORKSPACE]);
		const frames: ServerFrame[] = [];
		const beyondLimit = connectRecording(hub, latecomer, frames);

		await beyondLimit.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);

		expect(frames).toEqual([
			{
				type: "presence_refused",
				workspace: WORKSPACE,
				object: OBJECT,
				reason: "object_full",
			},
		]);
	});
	test("refuses an actor beyond its limit of presences in one object while another actor still enters", async () => {
		const { hub, timers, member, database } = await startTimedHub();
		for (let i = 0; i < MAX_PRESENCES_PER_ACTOR_IN_OBJECT; i += 1)
			await connectRecording(hub, member, []).enter(
				WORKSPACE,
				OBJECT,
				INITIAL_PRESENCE,
			);
		const other = await joinedMemberOf(database, [WORKSPACE]);
		const refused: ServerFrame[] = [];
		const entered: ServerFrame[] = [];
		await connectRecording(hub, member, refused).enter(
			WORKSPACE,
			OBJECT,
			INITIAL_PRESENCE,
		);

		await connectRecording(hub, other, entered).enter(
			WORKSPACE,
			OBJECT,
			UPDATED_PRESENCE,
		);
		timers.expireAll();

		expect([refused, entered]).toEqual([
			[
				{
					type: "presence_refused",
					workspace: WORKSPACE,
					object: OBJECT,
					reason: "too_many_presences_of_actor",
				},
			],
			[
				{
					type: "presence",
					workspace: WORKSPACE,
					object: OBJECT,
					present: [
						...Array.from(
							{ length: MAX_PRESENCES_PER_ACTOR_IN_OBJECT },
							() => ({
								actor: { kind: "service_account" as const, id: member },
								...INITIAL_PRESENCE,
							}),
						),
						{
							actor: { kind: "service_account" as const, id: other },
							...UPDATED_PRESENCE,
						},
					],
				},
			],
		]);
	});

	test("accepts a presence state at the size limit", async () => {
		const { hub, member } = await startTimedHub();
		const frames: ServerFrame[] = [];
		const connection = connectRecording(hub, member, frames);

		await connection.enter(WORKSPACE, OBJECT, LARGEST_PRESENCE);

		expect(frames).toEqual([presenceOf(member, [LARGEST_PRESENCE])]);
	});

	test.each([
		["one byte longer than the limit", OVERSIZED_PRESENCE],
		[
			"within the limit in characters but over it in UTF-8 bytes",
			MULTIBYTE_OVERSIZED_PRESENCE,
		],
	])("refuses an enter whose presence state is %s", async (_case, state) => {
		const { hub, member } = await startTimedHub();
		const frames: ServerFrame[] = [];
		const connection = connectRecording(hub, member, frames);

		await connection.enter(WORKSPACE, OBJECT, state);

		expect(frames).toEqual([
			{
				type: "presence_refused",
				workspace: WORKSPACE,
				object: OBJECT,
				reason: "state_too_large",
			},
		]);
	});

	test("ends the presence of a member whose update is larger than the limit and removes it for the others", async () => {
		const { hub, timers, member } = await startTimedHub();
		const sender: ServerFrame[] = [];
		const watcher: ServerFrame[] = [];
		const sending = connectRecording(hub, member, sender);
		const watching = connectRecording(hub, member, watcher);
		await sending.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		await watching.enter(WORKSPACE, OBJECT, INITIAL_PRESENCE);
		timers.expireAll();
		timers.expireAll();
		sender.length = 0;
		watcher.length = 0;

		await sending.enter(WORKSPACE, OBJECT, OVERSIZED_PRESENCE);
		timers.expireAll();

		expect([sender, watcher]).toEqual([
			[
				{
					type: "presence_refused",
					workspace: WORKSPACE,
					object: OBJECT,
					reason: "state_too_large",
				},
			],
			[presenceOf(member, [INITIAL_PRESENCE])],
		]);
	});
});

function connectRecording(
	hub: RealtimeHub,
	serviceAccount: ActorId,
	frames: ServerFrame[],
): RealtimeConnection {
	const { logger } = recordingLogger();
	return hub.connect(
		{
			actor: { kind: "service_account", id: serviceAccount },
			workspaces: ScopeList.UNLIMITED,
		},
		(frame) => frames.push(frame),
		logger,
	);
}

function connectAs(
	hub: RealtimeHub,
	serviceAccount: ActorId,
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

async function bindDocument(database: FreshDatabase): Promise<void> {
	await database.sql.begin(async (transaction) => {
		const call = {
			plugin: OBJECT.plugin,
			workspace: WORKSPACE,
			operation: "draftEntry",
			kind: "mutation",
		} as const;
		const rights = { read: ENTRY_RIGHT, edit: ENTRY_RIGHT };
		await objectRegisterOf({ ...call, transaction }).register([
			{ type: OBJECT.type, id: OBJECT.id, title: "Draft" },
		]);
		await collabOf({
			...call,
			transaction: statementsIn(transaction),
			grantableRights: new Set([ENTRY_RIGHT]),
			now: () => NOW,
		}).bind({ type: OBJECT.type, id: OBJECT.id }, rights);
	});
}

type RunningHub = {
	readonly hub: RealtimeHub;
	stop(): Promise<void>;
};

function startHubOn(database: FreshDatabase): RunningHub {
	const { logger } = recordingLogger();
	const sql = new SQL(database.url, { max: 2 });
	const hub = createRealtimeHub({
		sql,
		logger,
		setTimer: setSystemTimer,
		documents: collabStoreOf(sql),
	});
	let isStopped = false;
	const stop = async () => {
		if (isStopped) return;
		isStopped = true;
		await hub.stop();
		await sql.close();
	};
	cleanups.push(stop);
	return { hub, stop };
}

type StoreHold = {
	readonly hasResult: Promise<void>;
	release(): void;
};

class NextStoreHold {
	#next: {
		readonly result: PromiseWithResolvers<void>;
		readonly released: PromiseWithResolvers<void>;
	} | null = null;

	arm(): StoreHold {
		const hold = {
			result: Promise.withResolvers<void>(),
			released: Promise.withResolvers<void>(),
		};
		this.#next = hold;
		return {
			hasResult: hold.result.promise,
			release: () => hold.released.resolve(),
		};
	}

	async pass<Result>(call: () => Promise<Result>): Promise<Result> {
		const hold = this.#next;
		this.#next = null;
		const result = await call();
		hold?.result.resolve();
		await hold?.released.promise;
		return result;
	}
}

type HoldingHub = RunningHub & {
	holdNextOpen(): StoreHold;
	holdNextEdit(): StoreHold;
};

function startHoldingHubOn(database: FreshDatabase): HoldingHub {
	const { logger } = recordingLogger();
	const sql = new SQL(database.url, { max: 2 });
	const stored = collabStoreOf(sql);
	const nextOpen = new NextStoreHold();
	const nextEdit = new NextStoreHold();
	const hub = createRealtimeHub({
		sql,
		logger,
		setTimer: setSystemTimer,
		documents: {
			open: (document, actor, held) =>
				nextOpen.pass(() => stored.open(document, actor, held)),
			edit: (document, actor, update, documentId) =>
				nextEdit.pass(() => stored.edit(document, actor, update, documentId)),
		},
	});
	const stop = async () => {
		await hub.stop();
		await sql.close();
	};
	cleanups.push(stop);
	return {
		hub,
		stop,
		holdNextOpen: () => nextOpen.arm(),
		holdNextEdit: () => nextEdit.arm(),
	};
}

const openedFrame = z.object({
	type: z.literal("document_opened"),
	update: z.string(),
});

const editedFrame = z.object({
	type: z.literal("document_edited"),
	update: z.string(),
});

function heldStateOf(doc: Y.Doc): HeldDocumentState {
	return { stateVector: Y.encodeStateVector(doc), documentId: null };
}

async function openedState(
	connection: RealtimeConnection,
	frames: ReceivedFrames<ServerFrame>,
	doc: Y.Doc,
): Promise<void> {
	await connection.openDocument(WORKSPACE, OBJECT, heldStateOf(doc));
	const opened = openedFrame.parse(await frames.next());
	Y.applyUpdate(doc, bytesOfBase64(opened.update));
}

async function typeInto(
	connection: RealtimeConnection,
	doc: Y.Doc,
	text: string,
): Promise<void> {
	const before = Y.encodeStateVector(doc);
	doc.getText("body").insert(doc.getText("body").length, text);
	await connection.editDocument(
		WORKSPACE,
		OBJECT,
		Y.encodeStateAsUpdate(doc, before),
		null,
	);
}

const storedUpdates = z.tuple([z.object({ count: z.number() })]);

const MAX_STORED_UPDATES = 50;

const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

const MEBIBYTE_OF_TEXT = "z".repeat(1024 * 1024);

async function removeAllFrom(
	connection: RealtimeConnection,
	doc: Y.Doc,
): Promise<void> {
	const before = Y.encodeStateVector(doc);
	doc.getText("body").delete(0, doc.getText("body").length);
	await connection.editDocument(
		WORKSPACE,
		OBJECT,
		Y.encodeStateAsUpdate(doc, before),
		null,
	);
}

describe("collab documents in the realtime hub", () => {
	test("keeps a document reopened on the same connection open when an edit of its closed session is refused", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		const other = await joinedMemberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub, holdNextEdit } = startHoldingHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, frames);
		const doc = new Y.Doc();
		await openedState(editor, frames, doc);
		const half = "y".repeat(MAX_DOCUMENT_BYTES / 2 + 1);
		await typeInto(editor, doc, half);
		const hold = holdNextEdit();
		const editing = typeInto(editor, doc, half);
		await hold.hasResult;
		editor.closeDocument(WORKSPACE, OBJECT);
		await openedState(editor, frames, new Y.Doc());
		const otherFrames = new ReceivedFrames<ServerFrame>();
		const otherEditor = connectAs(hub, other, otherFrames);
		const otherDoc = new Y.Doc();
		await openedState(otherEditor, otherFrames, otherDoc);

		hold.release();
		await editing;
		await typeInto(otherEditor, otherDoc, "still open");

		expect((await frames.next()).type).toBe("document_edited");
	});

	test("keeps a document reopened on the same connection open when a repeated open of its closed session is refused", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		const other = await joinedMemberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub, holdNextOpen } = startHoldingHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const reader = connectAs(hub, member, frames);
		await openedState(reader, frames, new Y.Doc());
		await database.sql`
			UPDATE core.memberships SET role = 'editor' WHERE actor_id = ${member}`;
		const hold = holdNextOpen();
		const repeating = reader.openDocument(
			WORKSPACE,
			OBJECT,
			heldStateOf(new Y.Doc()),
		);
		await hold.hasResult;
		reader.closeDocument(WORKSPACE, OBJECT);
		await database.sql`
			UPDATE core.memberships SET role = 'viewer' WHERE actor_id = ${member}`;
		await openedState(reader, frames, new Y.Doc());
		const editingFrames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, other, editingFrames);
		const doc = new Y.Doc();
		await openedState(editor, editingFrames, doc);

		hold.release();
		await repeating;
		await typeInto(editor, doc, "still open");

		expect((await frames.next()).type).toBe("document_edited");
	});

	test("sends no edit to a member whose role lacks the read right, neither while its open runs nor once it is refused", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		const outsider = await joinedInRoleOf(database, [WORKSPACE], "editor");
		await bindDocument(database);
		const { hub, holdNextOpen } = startHoldingHubOn(database);
		const editingFrames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, editingFrames);
		const doc = new Y.Doc();
		await openedState(editor, editingFrames, doc);
		const frames: ServerFrame[] = [];
		const reader = connectRecording(hub, outsider, frames);
		const hold = holdNextOpen();
		const opening = reader.openDocument(
			WORKSPACE,
			OBJECT,
			heldStateOf(new Y.Doc()),
		);
		await hold.hasResult;

		await typeInto(editor, doc, "while opening");
		hold.release();
		await opening;
		await typeInto(editor, doc, " after refusal");

		expect(frames).toEqual([
			{
				type: "document_refused",
				workspace: WORKSPACE,
				object: OBJECT,
				reason: "missing_right",
			},
		]);
	});

	test("sends a reader the edits stored while its open runs, after the state it opened", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		const other = await joinedMemberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub, holdNextOpen } = startHoldingHubOn(database);
		const editingFrames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, editingFrames);
		const doc = new Y.Doc();
		await openedState(editor, editingFrames, doc);
		await typeInto(editor, doc, "before ");
		const frames = new ReceivedFrames<ServerFrame>();
		const reader = connectAs(hub, other, frames);
		const read = new Y.Doc();
		const hold = holdNextOpen();
		const opening = openedState(reader, frames, read);
		await hold.hasResult;

		await typeInto(editor, doc, "during open");
		hold.release();
		await opening;
		const missed = editedFrame.parse(await frames.next());
		Y.applyUpdate(read, bytesOfBase64(missed.update));

		expect(read.getText("body").toString()).toBe("before during open");
	});

	test("restores a document from its stored updates once the instance has restarted", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const before = startHubOn(database);
		const editingFrames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(before.hub, member, editingFrames);
		const doc = new Y.Doc();
		await openedState(editor, editingFrames, doc);
		await typeInto(editor, doc, "Kept ");
		await typeInto(editor, doc, "after restart");
		await before.stop();
		const after = startHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const reader = connectAs(after.hub, member, frames);
		const restored = new Y.Doc();

		await openedState(reader, frames, restored);

		expect(restored.getText("body").toString()).toBe("Kept after restart");
	});

	test("keeps at most 50 stored updates of a document while it is edited, and keeps its state", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub } = startHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, frames);
		const doc = new Y.Doc();
		await openedState(editor, frames, doc);

		for (let edit = 0; edit < 120; edit += 1) await typeInto(editor, doc, "x");
		const [{ count }] = storedUpdates.parse(
			await database.sql`SELECT count(*)::integer AS count FROM core.collab_updates`,
		);
		const reread = new Y.Doc();
		await openedState(connectAs(hub, member, frames), frames, reread);

		expect(count).toBeLessThanOrEqual(MAX_STORED_UPDATES);
		expect(reread.getText("body").toString()).toBe("x".repeat(120));
	});

	test("accepts edits that together exceed the size limit as long as the state they leave fits", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub } = startHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, frames);
		const doc = new Y.Doc();
		await openedState(editor, frames, doc);

		for (let round = 0; round < 10; round += 1) {
			await typeInto(editor, doc, MEBIBYTE_OF_TEXT);
			await removeAllFrom(editor, doc);
		}
		await typeInto(editor, doc, "kept");
		const reread = new Y.Doc();
		await openedState(connectAs(hub, member, frames), frames, reread);

		expect(reread.getText("body").toString()).toBe("kept");
	});

	test("refuses an edit whose state would exceed the size limit as document_full and stores nothing of it", async () => {
		const database = await migratedDatabase();
		const member = await memberOf(database, [WORKSPACE]);
		await bindDocument(database);
		const { hub } = startHubOn(database);
		const frames = new ReceivedFrames<ServerFrame>();
		const editor = connectAs(hub, member, frames);
		const doc = new Y.Doc();
		await openedState(editor, frames, doc);
		const half = "y".repeat(MAX_DOCUMENT_BYTES / 2 + 1);
		await typeInto(editor, doc, half);

		await typeInto(editor, doc, half);
		const refusal = await frames.next();
		const reread = new Y.Doc();
		await openedState(connectAs(hub, member, frames), frames, reread);

		expect(refusal).toEqual({
			type: "document_refused",
			workspace: WORKSPACE,
			object: OBJECT,
			reason: "document_full",
		});
		expect(reread.getText("body").toString()).toBe(half);
	});
});
