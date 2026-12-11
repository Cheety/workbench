import type { CollabReader } from "./collab.ts";
import type { OperationInvoker } from "./operation-invoker.ts";
import type { Schema } from "./schema.ts";
import type { Sql } from "./sql.ts";
import type { WorkspaceId } from "./workspace-id.ts";

/**
 * An immutable past-tense fact a plugin (or `"core"`) publishes from a
 * mutation. `plugin` is the publishing plugin's ID, `name` is ASCII PascalCase
 * (such as `"WorkspaceRenamed"`), and `version` is a positive integer.
 */
export type EventDefinition<Payload> = {
	readonly plugin: string;
	readonly name: string;
	readonly version: number;
	/**
	 * Schema of the event's payload. Because the core persists payloads as
	 * Postgres `jsonb` and validates the parsed JSON again when delivering, the
	 * passed payload and validated output may be nested at most 100 levels
	 * deep, the output must serialize to JSON with only well-formed Unicode
	 * strings and keys free of NUL (`\u0000`) characters and lone surrogates,
	 * and `payload` must accept its own parsed JSON representation without
	 * changing the serialized JSON form; otherwise `ctx.publish` throws.
	 */
	readonly payload: Schema<Payload>;
};

export function defineEvent<Payload>(
	definition: EventDefinition<Payload>,
): EventDefinition<Payload> {
	return definition;
}

/**
 * An event as delivered to a subscriber's handler; `name` is the qualified
 * event name `<plugin>.<name>`.
 */
export type PublishedEvent<Payload> = {
	readonly id: string;
	readonly name: string;
	readonly version: number;
	readonly occurredAt: Date;
	readonly workspace: WorkspaceId;
	readonly payload: Payload;
};

/**
 * Context of an event delivery attempt. `sql` runs in a savepoint with
 * `search_path` set to the subscribing plugin's schema; `random()` returns a
 * number in `[0, 1)`, and `newId()` a UUID. `sql` and `invoke` reject once the
 * handler timeout expires.
 */
export type EventHandlerContext = OperationInvoker & {
	readonly sql: Sql;
	readonly collab: CollabReader;
	now(): Date;
	newId(): string;
	random(): number;
};

/**
 * Subscribes a plugin to `event`; requires `eventSubscriptionCapability(event)`
 * in `manifest.capabilities`. `handle` is called at least once per published
 * event; if it throws or times out, its database writes roll back and the core
 * retries with backoff until delivery succeeds, reaches 25 attempts or passes
 * the 30-day delivery deadline.
 */
export type EventSubscription<Payload> = {
	readonly event: EventDefinition<Payload>;
	handle(
		event: PublishedEvent<Payload>,
		ctx: EventHandlerContext,
	): Promise<void>;
};

export function defineEventSubscription<Payload>(
	subscription: EventSubscription<Payload>,
): EventSubscription<Payload> {
	return subscription;
}

export type EventSubscriptionCapability = {
	readonly event: string;
};

const EVENT_SUBSCRIPTION_CAPABILITY_PREFIX = "event:";

type EventNameParts = Pick<EventDefinition<unknown>, "plugin" | "name">;

const EVENT_NAME_SEPARATOR = ".";

const EVENT_DEFINITION_NAME = /^[A-Z][A-Za-z0-9]*$/;

/** Whether `name` is ASCII PascalCase starting with an uppercase letter, as `EventDefinition.name` requires. */
export function isEventDefinitionName(name: unknown): name is string {
	return typeof name === "string" && EVENT_DEFINITION_NAME.test(name);
}

/** The qualified event name `<plugin>.<name>`. */
export function eventName(
	event: EventNameParts,
): `${string}${typeof EVENT_NAME_SEPARATOR}${string}` {
	return `${event.plugin}${EVENT_NAME_SEPARATOR}${event.name}`;
}

/** Splits a qualified event name `<plugin>.<name>` at the first dot, or returns `undefined` if it contains none. */
export function eventNameParts(name: string): EventNameParts | undefined {
	const separator = name.indexOf(EVENT_NAME_SEPARATOR);
	return separator === -1
		? undefined
		: {
				plugin: name.slice(0, separator),
				name: name.slice(separator + EVENT_NAME_SEPARATOR.length),
			};
}

/** The name of the capability under which a plugin declares an event subscription. */
export type EventSubscriptionCapabilityName =
	`${typeof EVENT_SUBSCRIPTION_CAPABILITY_PREFIX}${string}${typeof EVENT_NAME_SEPARATOR}${string}`;

/** The capability name `event:<plugin>.<name>` a plugin declares in `manifest.capabilities` to subscribe to `event`. */
export function eventSubscriptionCapability(
	event: EventNameParts,
): EventSubscriptionCapabilityName {
	return `${EVENT_SUBSCRIPTION_CAPABILITY_PREFIX}${eventName(event)}`;
}

/** The qualified event name `<plugin>.<name>` of an `event:...` capability, or `undefined` for any other capability string. */
export function subscribedEventOf(capability: string): string | undefined {
	return capability.startsWith(EVENT_SUBSCRIPTION_CAPABILITY_PREFIX)
		? capability.slice(EVENT_SUBSCRIPTION_CAPABILITY_PREFIX.length)
		: undefined;
}
