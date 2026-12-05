import type { Actor, ActorKind, JsonValue } from "@workbench/sdk";
import type { SQL } from "bun";
import type { ScopeList } from "./api-tokens.ts";
import { parseJsonText } from "./json-text.ts";
import type { Logger } from "./logger.ts";
import { findMembership } from "./memberships.ts";
import {
	committedMessageSchema,
	isQualifiedChannelName,
	MESSAGE_NOTIFICATIONS,
	REVOCATION_NOTIFICATIONS,
	type Revocation,
	revocationSchema,
} from "./realtime.ts";
import { isDeactivatedOrMissingServiceAccount } from "./service-accounts.ts";
import { isDeactivatedOrMissingUser } from "./users.ts";

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 100;

const MAX_ACCESS_CHECKS = 3;

export type SubscriptionRefusal =
	| "invalid_channel"
	| "workspace_not_found"
	| "workspace_outside_token_scope"
	| "too_many_subscriptions"
	| "access_check_overtaken";

export type SubscriptionEnd = "access_revoked" | "interrupted";

/** What the core sends a connected client. */
export type ServerFrame =
	| {
			readonly type: "subscribed";
			readonly workspace: string;
			readonly channel: string;
	  }
	| {
			readonly type: "refused";
			readonly workspace: string;
			readonly channel: string;
			readonly reason: SubscriptionRefusal;
	  }
	| {
			readonly type: "message";
			readonly workspace: string;
			readonly channel: string;
			readonly payload: JsonValue;
	  }
	| {
			readonly type: "ended";
			readonly workspace: string;
			readonly channel: string;
			readonly reason: SubscriptionEnd;
	  };

/** The authenticated actor of a connection and the workspaces its token reaches. */
export type RealtimeCaller = {
	readonly actor: Actor;
	readonly workspaces: ScopeList;
};

export type RealtimeConnection = {
	/**
	 * Subscribes the connection to `channel` of `workspace` while its actor is
	 * an active member of the workspace and the workspace is not in the trash;
	 * answers with `subscribed` or `refused`.
	 */
	subscribe(workspace: string, channel: string): Promise<void>;
	unsubscribe(workspace: string, channel: string): void;
	close(): void;
};

export type RealtimeHub = {
	connect(
		caller: RealtimeCaller,
		send: (frame: ServerFrame) => void,
		logger: Logger,
	): RealtimeConnection;
	stop(): Promise<void>;
};

export type RealtimeHubOptions = {
	readonly sql: SQL;
	readonly logger: Logger;
};

type Subscription = {
	readonly workspace: string;
	readonly channel: string;
};

type Subscriber = {
	readonly caller: RealtimeCaller;
	readonly send: (frame: ServerFrame) => void;
	readonly logger: Logger;
	readonly subscriptions: Map<string, Subscription>;
	/**
	 * The subscriptions whose access check still runs, each with a token of
	 * its own: an unsubscribe withdraws it, so the check that finds another
	 * token or none answers nothing.
	 */
	readonly checking: Map<string, object>;
};

function keyOf({ workspace, channel }: Subscription): string {
	return `${workspace} ${channel}`;
}

function isSameActor(one: Actor, other: Actor): boolean {
	return one.kind === other.kind && one.id === other.id;
}

function isCovered(
	revocation: Revocation,
	actor: Actor,
	{ workspace }: Subscription,
): boolean {
	switch (revocation.kind) {
		case "membership":
			return (
				revocation.workspace === workspace &&
				isSameActor(revocation.actor, actor)
			);
		case "workspace":
			return revocation.workspace === workspace;
		case "actor":
			return isSameActor(revocation.actor, actor);
	}
}

const IS_DEACTIVATED_OR_MISSING: Record<
	ActorKind,
	(sql: SQL, id: string) => Promise<boolean>
> = {
	user: isDeactivatedOrMissingUser,
	service_account: isDeactivatedOrMissingServiceAccount,
};

async function mayAccess(
	sql: SQL,
	actor: Actor,
	workspace: string,
): Promise<boolean> {
	if (await IS_DEACTIVATED_OR_MISSING[actor.kind](sql, actor.id)) return false;
	const membership = await findMembership(sql, workspace, actor, "none");
	return membership.kind === "member";
}

type AccessCheck = "allowed" | "denied" | "overtaken";

const REFUSAL_OF: Record<AccessCheck, SubscriptionRefusal | undefined> = {
	allowed: undefined,
	denied: "workspace_not_found",
	overtaken: "access_check_overtaken",
};

type Listening = {
	unlisten(): Promise<void>;
};

/**
 * Creates the hub that delivers the messages of committed mutations to the
 * subscribers of their channels and ends subscriptions whose access the core
 * revokes, both as Postgres notifications on one dedicated connection. It
 * listens from the first subscription on, so an instance starts without
 * Postgres.
 */
export function createRealtimeHub({
	sql,
	logger,
}: RealtimeHubOptions): RealtimeHub {
	const subscribers = new Set<Subscriber>();
	const channels = new Map<string, Set<Subscriber>>();
	// Counts the revocations received and the resumptions of the connection
	// that carries them, which may have lost some.
	let revocationsReceived = 0;
	let hasConnectedBefore = false;
	let listening: Promise<Listening> | null = null;

	const remove = (subscriber: Subscriber, subscription: Subscription) => {
		const key = keyOf(subscription);
		subscriber.checking.delete(key);
		subscriber.subscriptions.delete(key);
		const listeners = channels.get(key);
		listeners?.delete(subscriber);
		if (listeners?.size === 0) channels.delete(key);
	};

	const end = (
		subscriber: Subscriber,
		subscription: Subscription,
		reason: SubscriptionEnd,
	) => {
		remove(subscriber, subscription);
		subscriber.logger.info("realtime subscription ended", {
			actor: subscriber.caller.actor,
			...subscription,
			reason,
		});
		subscriber.send({ type: "ended", ...subscription, reason });
	};

	const endAll = (
		covers: (subscriber: Subscriber, subscription: Subscription) => boolean,
		reason: SubscriptionEnd,
	) => {
		for (const subscriber of subscribers)
			for (const subscription of [...subscriber.subscriptions.values()])
				if (covers(subscriber, subscription))
					end(subscriber, subscription, reason);
	};

	const deliver = (notification: string) => {
		const text = parseJsonText(notification);
		const message = committedMessageSchema.safeParse(
			text.parsed ? text.value : undefined,
		);
		if (!message.success) {
			logger.error("realtime notification unreadable", {
				notification: MESSAGE_NOTIFICATIONS,
			});
			return;
		}
		const { workspace, channel, payload } = message.data;
		for (const subscriber of channels.get(keyOf({ workspace, channel })) ?? [])
			subscriber.send({ type: "message", workspace, channel, payload });
	};

	const revoke = (notification: string) => {
		revocationsReceived += 1;
		const text = parseJsonText(notification);
		const revocation = revocationSchema.safeParse(
			text.parsed ? text.value : undefined,
		);
		if (!revocation.success) {
			logger.error("realtime notification unreadable", {
				notification: REVOCATION_NOTIFICATIONS,
			});
			endAll(() => true, "interrupted");
			return;
		}
		endAll(
			(subscriber, subscription) =>
				isCovered(revocation.data, subscriber.caller.actor, subscription),
			"access_revoked",
		);
	};

	const notificationsConnected = () => {
		if (hasConnectedBefore) {
			revocationsReceived += 1;
			logger.warn("realtime notifications resumed");
			endAll(() => true, "interrupted");
		}
		hasConnectedBefore = true;
	};

	const startListening = async (): Promise<Listening> => {
		const messages = await sql.listen(MESSAGE_NOTIFICATIONS, deliver);
		const revoked = await sql.listen(
			REVOCATION_NOTIFICATIONS,
			revoke,
			notificationsConnected,
		);
		return {
			unlisten: async () => {
				await messages.unlisten();
				await revoked.unlisten();
			},
		};
	};

	const listen = (): Promise<Listening> => {
		listening ??= startListening().catch((error: unknown) => {
			listening = null;
			throw error;
		});
		return listening;
	};

	const checkAccess = async (
		subscriber: Subscriber,
		{ workspace }: Subscription,
	): Promise<AccessCheck> => {
		await listen();
		// A revocation that arrives while the check runs may have committed
		// after the check read the membership; then the check runs again, up
		// to a bound, so a stream of revocations cannot hold it forever.
		for (let checks = 0; checks < MAX_ACCESS_CHECKS; checks += 1) {
			const revocationsBefore = revocationsReceived;
			const isAllowed = await mayAccess(
				sql,
				subscriber.caller.actor,
				workspace,
			);
			if (revocationsBefore === revocationsReceived)
				return isAllowed ? "allowed" : "denied";
		}
		return "overtaken";
	};

	const subscribe = async (
		subscriber: Subscriber,
		subscription: Subscription,
	): Promise<void> => {
		const refuse = (reason: SubscriptionRefusal) => {
			subscriber.logger.warn("realtime subscription refused", {
				actor: subscriber.caller.actor,
				...subscription,
				reason,
			});
			subscriber.send({ type: "refused", ...subscription, reason });
		};
		if (!isQualifiedChannelName(subscription.channel))
			return refuse("invalid_channel");
		const key = keyOf(subscription);
		if (subscriber.checking.has(key)) return;
		if (!subscriber.subscriptions.has(key)) {
			if (
				subscriber.subscriptions.size + subscriber.checking.size >=
				MAX_SUBSCRIPTIONS_PER_CONNECTION
			)
				return refuse("too_many_subscriptions");
			if (!subscriber.caller.workspaces.includes(subscription.workspace))
				return refuse("workspace_outside_token_scope");
			const check = {};
			subscriber.checking.set(key, check);
			let access: AccessCheck = "denied";
			let isWithdrawn = true;
			try {
				access = await checkAccess(subscriber, subscription);
			} finally {
				isWithdrawn = subscriber.checking.get(key) !== check;
				if (!isWithdrawn) subscriber.checking.delete(key);
			}
			if (isWithdrawn) return;
			const refusal = REFUSAL_OF[access];
			if (refusal !== undefined) return refuse(refusal);
			subscriber.subscriptions.set(key, subscription);
			const listeners = channels.get(key) ?? new Set();
			listeners.add(subscriber);
			channels.set(key, listeners);
		}
		subscriber.send({ type: "subscribed", ...subscription });
	};

	return {
		connect: (caller, send, connectionLogger) => {
			const subscriber: Subscriber = {
				caller,
				send,
				logger: connectionLogger,
				subscriptions: new Map(),
				checking: new Map(),
			};
			subscribers.add(subscriber);
			return {
				subscribe: (workspace, channel) =>
					subscribe(subscriber, { workspace, channel }),
				unsubscribe: (workspace, channel) =>
					remove(subscriber, { workspace, channel }),
				close: () => {
					subscriber.checking.clear();
					for (const subscription of [...subscriber.subscriptions.values()])
						remove(subscriber, subscription);
					subscribers.delete(subscriber);
				},
			};
		},
		stop: async () => {
			if (listening !== null) await (await listening).unlisten();
		},
	};
}
