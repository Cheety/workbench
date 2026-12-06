import type {
	Actor,
	ActorKind,
	ObjectPresence,
	ObjectRef,
	PresenceState,
} from "@workbench/sdk";
import type { SQL } from "bun";
import type { ScopeList } from "./api-tokens.ts";
import {
	type CollabStore,
	isValidStateVector,
	isValidUpdate,
	type OpenedCollabDocument,
} from "./collab-documents.ts";
import type { SetTimer } from "./hook-timeout.ts";
import { parseJsonText } from "./json-text.ts";
import type { Logger } from "./logger.ts";
import { findMembership } from "./memberships.ts";
import {
	committedMessageSchema,
	isQualifiedChannelName,
	isValidObjectRef,
	MESSAGE_NOTIFICATIONS,
	type PresenceLookup,
	REVOCATION_NOTIFICATIONS,
	type Revocation,
	revocationSchema,
} from "./realtime.ts";
import {
	type AddressedChannel,
	type AddressedObject,
	base64Of,
	channelKeyOf,
	type DocumentRefusal,
	MAX_DOCUMENTS_PER_CONNECTION,
	MAX_PRESENCES_PER_CONNECTION,
	objectKeyOf,
	type PresenceRefusal,
	type RealtimeEnd,
	type ServerFrame,
	type SubscriptionRefusal,
} from "./realtime-frames.ts";
import { isDeactivatedOrMissingServiceAccount } from "./service-accounts.ts";
import { isDeactivatedOrMissingUser } from "./users.ts";

const MAX_SUBSCRIPTIONS_PER_CONNECTION = 100;

const MAX_ACCESS_CHECKS = 3;

const MAX_PRESENCES_PER_OBJECT = 100;

const MAX_PRESENCES_PER_ACTOR_IN_OBJECT = 5;

const PRESENCE_INTERVAL_MS = 50;

const MAX_PRESENCE_STATE_BYTES = 512;

const presenceStateEncoder = new TextEncoder();

function isWithinPresenceStateLimit({
	cursor,
	selection,
}: PresenceState): boolean {
	const serialized = JSON.stringify({ cursor, selection });
	return (
		presenceStateEncoder.encode(serialized).byteLength <=
		MAX_PRESENCE_STATE_BYTES
	);
}

export type RealtimeCaller = {
	readonly actor: Actor;
	readonly workspaces: ScopeList;
};

export type RealtimeConnection = {
	subscribe(workspace: string, channel: string): Promise<void>;
	unsubscribe(workspace: string, channel: string): void;
	enter(
		workspace: string,
		object: ObjectRef,
		state: PresenceState,
	): Promise<void>;
	leave(workspace: string, object: ObjectRef): void;
	openDocument(
		workspace: string,
		object: ObjectRef,
		stateVector: Uint8Array,
	): Promise<void>;
	editDocument(
		workspace: string,
		object: ObjectRef,
		update: Uint8Array,
	): Promise<void>;
	closeDocument(workspace: string, object: ObjectRef): void;
	close(): void;
};

export type RealtimeHub = {
	connect(
		caller: RealtimeCaller,
		send: (frame: ServerFrame) => void,
		logger: Logger,
	): RealtimeConnection;
	readonly presenceIn: PresenceLookup;
	stop(): Promise<void>;
};

export type RealtimeHubOptions = {
	readonly sql: SQL;
	readonly logger: Logger;
	readonly setTimer: SetTimer;
	readonly documents: CollabStore;
};

type Subscription = AddressedChannel;

type SubscriptionCheck = {
	readonly subscription: Subscription;
};

type PresenceCheck = {
	state: PresenceState;
};

/** An open whose checks still run, with the edits stored meanwhile. */
type DocumentCheck = {
	readonly missedEdits: Uint8Array[];
};

type DocumentAdmission =
	| OpenedCollabDocument
	| { readonly kind: "refused"; readonly reason: DocumentRefusal };

/**
 * The access checks of one kind that still run for a connection, by key.
 * Each counts against the connection's limit until it finishes, also after
 * it was withdrawn; a check whose key is withdrawn or checked anew
 * meanwhile ends as `withdrawn`.
 */
class PendingChecks<Check extends object> {
	readonly #checks = new Map<string, Check>();
	#running = 0;

	get running(): number {
		return this.#running;
	}

	find(key: string): Check | undefined {
		return this.#checks.get(key);
	}

	withdraw(key: string): void {
		this.#checks.delete(key);
	}

	clear(): void {
		this.#checks.clear();
	}

	async run<Outcome>(
		key: string,
		check: Check,
		access: () => Promise<Outcome>,
	): Promise<Outcome | "withdrawn"> {
		this.#checks.set(key, check);
		this.#running += 1;
		let outcome: Outcome | "withdrawn" = "withdrawn";
		try {
			outcome = await access();
		} finally {
			this.#running -= 1;
			if (this.#checks.get(key) === check) this.#checks.delete(key);
			else outcome = "withdrawn";
		}
		return outcome;
	}
}

type Subscriber = {
	readonly caller: RealtimeCaller;
	readonly send: (frame: ServerFrame) => void;
	readonly logger: Logger;
	readonly subscriptions: Map<string, Subscription>;
	readonly checkingSubscriptions: PendingChecks<SubscriptionCheck>;
	readonly presences: Map<string, AddressedObject>;
	readonly checkingPresences: PendingChecks<PresenceCheck>;
	readonly documents: Map<string, AddressedObject>;
	readonly checkingDocuments: PendingChecks<DocumentCheck>;
};

type PresentObject = {
	readonly addressed: AddressedObject;
	readonly members: Map<Subscriber, PresenceState>;
	hasUnsentChange: boolean;
	cancelPause: (() => void) | null;
};

function presenceOf(entry: PresentObject): ObjectPresence[] {
	return Array.from(entry.members, ([subscriber, state]) => ({
		actor: subscriber.caller.actor,
		cursor: state.cursor,
		selection: state.selection,
	}));
}

function isSameActor(one: Actor, other: Actor): boolean {
	return one.kind === other.kind && one.id === other.id;
}

function presencesOf(actor: Actor, entry: PresentObject): number {
	let count = 0;
	for (const member of entry.members.keys())
		if (isSameActor(member.caller.actor, actor)) count += 1;
	return count;
}

function isCovered(
	revocation: Revocation,
	actor: Actor,
	workspace: string,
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

const PRESENCE_REFUSAL_OF: Record<AccessCheck, PresenceRefusal | undefined> = {
	allowed: undefined,
	denied: "workspace_not_found",
	overtaken: "access_check_overtaken",
};

type Listening = {
	unlisten(): Promise<void>;
};

export function createRealtimeHub({
	sql,
	logger,
	setTimer,
	documents,
}: RealtimeHubOptions): RealtimeHub {
	const subscribers = new Set<Subscriber>();
	const openDocuments = new Map<string, Set<Subscriber>>();
	const openingDocuments = new Map<string, Set<DocumentCheck>>();
	const channels = new Map<string, Set<Subscriber>>();
	const objects = new Map<string, PresentObject>();
	let revocationsReceived = 0;
	let hasConnectedBefore = false;
	let listening: Promise<Listening> | null = null;

	const remove = (subscriber: Subscriber, subscription: Subscription) => {
		const key = channelKeyOf(subscription);
		subscriber.checkingSubscriptions.withdraw(key);
		subscriber.subscriptions.delete(key);
		const listeners = channels.get(key);
		listeners?.delete(subscriber);
		if (listeners?.size === 0) channels.delete(key);
	};

	const broadcastPresence = (entry: PresentObject) => {
		const present = presenceOf(entry);
		for (const subscriber of entry.members.keys())
			subscriber.send({ type: "presence", ...entry.addressed, present });
	};

	const pausePresence = (entry: PresentObject) => {
		entry.cancelPause = setTimer(() => {
			entry.cancelPause = null;
			if (!entry.hasUnsentChange) return;
			entry.hasUnsentChange = false;
			broadcastPresence(entry);
			pausePresence(entry);
		}, PRESENCE_INTERVAL_MS);
	};

	const presenceChanged = (key: string) => {
		const entry = objects.get(key);
		if (entry === undefined) return;
		if (entry.cancelPause !== null) {
			entry.hasUnsentChange = true;
			return;
		}
		broadcastPresence(entry);
		pausePresence(entry);
	};

	const detachPresence = (
		subscriber: Subscriber,
		addressed: AddressedObject,
	): string | undefined => {
		const key = objectKeyOf(addressed);
		subscriber.checkingPresences.withdraw(key);
		if (!subscriber.presences.delete(key)) return undefined;
		const entry = objects.get(key);
		if (entry === undefined) return undefined;
		entry.members.delete(subscriber);
		if (entry.members.size > 0) return key;
		entry.cancelPause?.();
		objects.delete(key);
		return undefined;
	};

	const leavePresence = (
		subscriber: Subscriber,
		addressed: AddressedObject,
	) => {
		const remainingKey = detachPresence(subscriber, addressed);
		if (remainingKey !== undefined) presenceChanged(remainingKey);
	};

	const end = (
		subscriber: Subscriber,
		subscription: Subscription,
		reason: RealtimeEnd,
	) => {
		remove(subscriber, subscription);
		subscriber.logger.info("realtime subscription ended", {
			actor: subscriber.caller.actor,
			...subscription,
			reason,
		});
		subscriber.send({ type: "ended", ...subscription, reason });
	};

	const endPresence = (
		subscriber: Subscriber,
		addressed: AddressedObject,
		reason: RealtimeEnd,
	): string | undefined => {
		const remainingKey = detachPresence(subscriber, addressed);
		subscriber.logger.info("realtime presence ended", {
			actor: subscriber.caller.actor,
			...addressed,
			reason,
		});
		subscriber.send({ type: "presence_ended", ...addressed, reason });
		return remainingKey;
	};

	const closeDocument = (
		subscriber: Subscriber,
		addressed: AddressedObject,
	) => {
		const key = objectKeyOf(addressed);
		subscriber.checkingDocuments.withdraw(key);
		subscriber.documents.delete(key);
		const editors = openDocuments.get(key);
		editors?.delete(subscriber);
		if (editors?.size === 0) openDocuments.delete(key);
	};

	const endDocument = (
		subscriber: Subscriber,
		addressed: AddressedObject,
		reason: RealtimeEnd,
	) => {
		closeDocument(subscriber, addressed);
		subscriber.logger.info("realtime document ended", {
			actor: subscriber.caller.actor,
			...addressed,
			reason,
		});
		subscriber.send({ type: "document_ended", ...addressed, reason });
	};

	const refuseDocument = (
		subscriber: Subscriber,
		addressed: AddressedObject,
		reason: DocumentRefusal,
	) => {
		subscriber.logger.warn("realtime document refused", {
			actor: subscriber.caller.actor,
			...addressed,
			reason,
		});
		subscriber.send({ type: "document_refused", ...addressed, reason });
	};

	const endAll = (
		covers: (subscriber: Subscriber, workspace: string) => boolean,
		reason: RealtimeEnd,
	) => {
		const affectedObjects = new Set<string>();
		for (const subscriber of subscribers) {
			for (const subscription of [...subscriber.subscriptions.values()])
				if (covers(subscriber, subscription.workspace))
					end(subscriber, subscription, reason);
			for (const addressed of [...subscriber.presences.values()])
				if (covers(subscriber, addressed.workspace)) {
					const remainingKey = endPresence(subscriber, addressed, reason);
					if (remainingKey !== undefined) affectedObjects.add(remainingKey);
				}
			for (const addressed of [...subscriber.documents.values()])
				if (covers(subscriber, addressed.workspace))
					endDocument(subscriber, addressed, reason);
		}
		for (const key of affectedObjects) presenceChanged(key);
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
		for (const subscriber of channels.get(
			channelKeyOf({ workspace, channel }),
		) ?? [])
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
			(subscriber, workspace) =>
				isCovered(revocation.data, subscriber.caller.actor, workspace),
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
		let revoked: SQL.ListenSubscription;
		try {
			revoked = await sql.listen(
				REVOCATION_NOTIFICATIONS,
				revoke,
				notificationsConnected,
			);
		} catch (error) {
			await messages.unlisten();
			throw error;
		}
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
		workspace: string,
	): Promise<AccessCheck> => {
		await listen();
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

	const refusedAs = (reason: DocumentRefusal): DocumentAdmission => ({
		kind: "refused",
		reason,
	});

	const readAsMember = async (
		subscriber: Subscriber,
		addressed: AddressedObject,
		stateVector: Uint8Array,
	): Promise<DocumentAdmission> => {
		const { actor } = subscriber.caller;
		if (!(await mayAccess(sql, actor, addressed.workspace)))
			return refusedAs("workspace_not_found");
		const opening = await documents.open(addressed, actor, stateVector);
		return opening.kind === "opened" ? opening : refusedAs(opening.kind);
	};

	/**
	 * Checks membership and the read right and reads the document, all again
	 * if a revocation arrived meanwhile: the reader joins the edits right after.
	 */
	const admitToDocument = async (
		subscriber: Subscriber,
		addressed: AddressedObject,
		stateVector: Uint8Array,
	): Promise<DocumentAdmission> => {
		await listen();
		for (let checks = 0; checks < MAX_ACCESS_CHECKS; checks += 1) {
			const revocationsBefore = revocationsReceived;
			const admission = await readAsMember(subscriber, addressed, stateVector);
			if (revocationsBefore === revocationsReceived) return admission;
		}
		return refusedAs("access_check_overtaken");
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
		const key = channelKeyOf(subscription);
		const checks = subscriber.checkingSubscriptions;
		if (checks.find(key) !== undefined) return;
		if (!subscriber.subscriptions.has(key)) {
			if (
				subscriber.subscriptions.size + checks.running >=
				MAX_SUBSCRIPTIONS_PER_CONNECTION
			)
				return refuse("too_many_subscriptions");
			if (!subscriber.caller.workspaces.includes(subscription.workspace))
				return refuse("workspace_outside_token_scope");
			const access = await checks.run(key, { subscription }, () =>
				checkAccess(subscriber, subscription.workspace),
			);
			if (access === "withdrawn") return;
			const refusal = REFUSAL_OF[access];
			if (refusal !== undefined) return refuse(refusal);
			subscriber.subscriptions.set(key, subscription);
			const listeners = channels.get(key) ?? new Set();
			listeners.add(subscriber);
			channels.set(key, listeners);
		}
		subscriber.send({ type: "subscribed", ...subscription });
	};

	const enter = async (
		subscriber: Subscriber,
		addressed: AddressedObject,
		state: PresenceState,
	): Promise<void> => {
		const refuse = (reason: PresenceRefusal) => {
			subscriber.logger.warn("realtime presence refused", {
				actor: subscriber.caller.actor,
				...addressed,
				reason,
			});
			subscriber.send({ type: "presence_refused", ...addressed, reason });
		};
		if (!isValidObjectRef(addressed.object)) return refuse("invalid_object");
		if (!isWithinPresenceStateLimit(state)) {
			leavePresence(subscriber, addressed);
			return refuse("state_too_large");
		}
		const key = objectKeyOf(addressed);
		if (subscriber.presences.has(key)) {
			const entry = objects.get(key);
			if (entry !== undefined) {
				entry.members.set(subscriber, state);
				presenceChanged(key);
			}
			return;
		}
		const checks = subscriber.checkingPresences;
		const pending = checks.find(key);
		if (pending !== undefined) {
			pending.state = state;
			return;
		}
		if (
			subscriber.presences.size + checks.running >=
			MAX_PRESENCES_PER_CONNECTION
		)
			return refuse("too_many_presences");
		if (!subscriber.caller.workspaces.includes(addressed.workspace))
			return refuse("workspace_outside_token_scope");
		const check: PresenceCheck = { state };
		const access = await checks.run(key, check, () =>
			checkAccess(subscriber, addressed.workspace),
		);
		if (access === "withdrawn") return;
		const refusal = PRESENCE_REFUSAL_OF[access];
		if (refusal !== undefined) return refuse(refusal);
		const entry = objects.get(key) ?? {
			addressed,
			members: new Map<Subscriber, PresenceState>(),
			hasUnsentChange: false,
			cancelPause: null,
		};
		if (
			presencesOf(subscriber.caller.actor, entry) >=
			MAX_PRESENCES_PER_ACTOR_IN_OBJECT
		)
			return refuse("too_many_presences_of_actor");
		if (entry.members.size >= MAX_PRESENCES_PER_OBJECT)
			return refuse("object_full");
		subscriber.presences.set(key, addressed);
		entry.members.set(subscriber, check.state);
		objects.set(key, entry);
		presenceChanged(key);
	};

	const sendOpened = (
		subscriber: Subscriber,
		addressed: AddressedObject,
		opened: OpenedCollabDocument,
	) =>
		subscriber.send({
			type: "document_opened",
			...addressed,
			update: base64Of(opened.update),
			stateVector: base64Of(opened.stateVector),
			editable: opened.isEditable,
		});

	const sendEdited = (
		subscriber: Subscriber,
		addressed: AddressedObject,
		update: Uint8Array,
	) =>
		subscriber.send({
			type: "document_edited",
			...addressed,
			update: base64Of(update),
		});

	/**
	 * Whether the session is still the connection's open one for its object; a
	 * session closed and opened again meanwhile is a new one.
	 */
	const isStillOpen = (subscriber: Subscriber, opened: AddressedObject) =>
		subscriber.documents.get(objectKeyOf(opened)) === opened;

	const reopenDocument = async (
		subscriber: Subscriber,
		opened: AddressedObject,
		stateVector: Uint8Array,
	): Promise<void> => {
		const opening = await documents.open(
			opened,
			subscriber.caller.actor,
			stateVector,
		);
		if (!isStillOpen(subscriber, opened)) return;
		if (opening.kind !== "opened") {
			closeDocument(subscriber, opened);
			return refuseDocument(subscriber, opened, opening.kind);
		}
		sendOpened(subscriber, opened, opening);
	};

	const startOpening = (key: string): DocumentCheck => {
		const check: DocumentCheck = { missedEdits: [] };
		const checks = openingDocuments.get(key) ?? new Set();
		checks.add(check);
		openingDocuments.set(key, checks);
		return check;
	};

	const stopOpening = (key: string, check: DocumentCheck) => {
		const checks = openingDocuments.get(key);
		checks?.delete(check);
		if (checks?.size === 0) openingDocuments.delete(key);
	};

	const openDocument = async (
		subscriber: Subscriber,
		addressed: AddressedObject,
		stateVector: Uint8Array,
	): Promise<void> => {
		const refuse = (reason: DocumentRefusal) =>
			refuseDocument(subscriber, addressed, reason);
		if (!isValidObjectRef(addressed.object)) return refuse("invalid_object");
		if (!isValidStateVector(stateVector)) return refuse("invalid_state_vector");
		const key = objectKeyOf(addressed);
		const checks = subscriber.checkingDocuments;
		if (checks.find(key) !== undefined) return;
		const opened = subscriber.documents.get(key);
		if (opened !== undefined)
			return reopenDocument(subscriber, opened, stateVector);
		if (
			subscriber.documents.size + checks.running >=
			MAX_DOCUMENTS_PER_CONNECTION
		)
			return refuse("too_many_documents");
		if (!subscriber.caller.workspaces.includes(addressed.workspace))
			return refuse("workspace_outside_token_scope");
		// Collects the edits stored while the open runs, which the state it reads
		// may lack; it stops collecting only in the step that joins the readers.
		const check = startOpening(key);
		try {
			const admission = await checks.run(key, check, () =>
				admitToDocument(subscriber, addressed, stateVector),
			);
			if (admission === "withdrawn") return;
			if (admission.kind === "refused") return refuse(admission.reason);
			subscriber.documents.set(key, addressed);
			const readers = openDocuments.get(key) ?? new Set();
			readers.add(subscriber);
			openDocuments.set(key, readers);
			sendOpened(subscriber, addressed, admission);
			for (const update of check.missedEdits)
				sendEdited(subscriber, addressed, update);
		} finally {
			stopOpening(key, check);
		}
	};

	const editDocument = async (
		subscriber: Subscriber,
		addressed: AddressedObject,
		update: Uint8Array,
	): Promise<void> => {
		const key = objectKeyOf(addressed);
		const opened = subscriber.documents.get(key);
		if (opened === undefined)
			return refuseDocument(subscriber, addressed, "document_not_open");
		if (!isValidUpdate(update)) {
			closeDocument(subscriber, opened);
			return refuseDocument(subscriber, addressed, "invalid_update");
		}
		const edit = await documents.edit(opened, subscriber.caller.actor, update);
		if (edit !== "stored") {
			if (!isStillOpen(subscriber, opened)) return;
			closeDocument(subscriber, opened);
			return refuseDocument(subscriber, addressed, edit);
		}
		for (const reader of openDocuments.get(key) ?? [])
			if (reader !== subscriber) sendEdited(reader, opened, update);
		for (const check of openingDocuments.get(key) ?? [])
			check.missedEdits.push(update);
	};

	return {
		connect: (caller, send, connectionLogger) => {
			const subscriber: Subscriber = {
				caller,
				send,
				logger: connectionLogger,
				subscriptions: new Map(),
				checkingSubscriptions: new PendingChecks(),
				presences: new Map(),
				checkingPresences: new PendingChecks(),
				documents: new Map(),
				checkingDocuments: new PendingChecks(),
			};
			subscribers.add(subscriber);
			return {
				subscribe: (workspace, channel) =>
					subscribe(subscriber, { workspace, channel }),
				unsubscribe: (workspace, channel) =>
					remove(subscriber, { workspace, channel }),
				enter: (workspace, object, state) =>
					enter(subscriber, { workspace, object }, state),
				leave: (workspace, object) =>
					leavePresence(subscriber, { workspace, object }),
				openDocument: (workspace, object, stateVector) =>
					openDocument(subscriber, { workspace, object }, stateVector),
				editDocument: (workspace, object, update) =>
					editDocument(subscriber, { workspace, object }, update),
				closeDocument: (workspace, object) =>
					closeDocument(subscriber, { workspace, object }),
				close: () => {
					subscriber.checkingSubscriptions.clear();
					subscriber.checkingPresences.clear();
					subscriber.checkingDocuments.clear();
					for (const addressed of [...subscriber.documents.values()])
						closeDocument(subscriber, addressed);
					for (const subscription of [...subscriber.subscriptions.values()])
						remove(subscriber, subscription);
					for (const addressed of [...subscriber.presences.values()])
						leavePresence(subscriber, addressed);
					subscribers.delete(subscriber);
				},
			};
		},
		presenceIn: (workspace, object) => {
			const entry = objects.get(objectKeyOf({ workspace, object }));
			return entry === undefined ? [] : presenceOf(entry);
		},
		stop: async () => {
			for (const entry of objects.values()) entry.cancelPause?.();
			objects.clear();
			openDocuments.clear();
			openingDocuments.clear();
			if (listening !== null) await (await listening).unlisten();
		},
	};
}
