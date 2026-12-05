import {
	ACTOR_KINDS,
	type Actor,
	type JsonValue,
	type OperationKind,
	type Realtime,
	type Sql,
} from "@workbench/sdk";
import { z } from "zod";
import { PLUGIN_ID_PATTERN } from "./plugin-id.ts";
import { quote } from "./quote.ts";

/** The Postgres channel that carries the messages of committed mutations. */
export const MESSAGE_NOTIFICATIONS = "workbench_realtime_messages";

/** The Postgres channel that names whose access to channels ended. */
export const REVOCATION_NOTIFICATIONS = "workbench_realtime_revocations";

const MAX_NOTIFICATION_BYTES = 7_999;

const MAX_CHANNEL_NAME_LENGTH = 100;

const CHANNEL_NAME_PATTERN = "[a-z0-9]+(?:[-._][a-z0-9]+)*";

const CHANNEL_NAME = new RegExp(`^${CHANNEL_NAME_PATTERN}$`);

const QUALIFIED_CHANNEL_NAME = new RegExp(
	`^${PLUGIN_ID_PATTERN}\\.${CHANNEL_NAME_PATTERN}$`,
);

const MAX_QUALIFIED_CHANNEL_NAME_LENGTH = 300;

export class InvalidChannelNameError extends Error {
	constructor(channel: string) {
		super(
			`the channel ${quote(channel)} must consist of lowercase letters and digits with single hyphens, dots or underscores between them, at most ${MAX_CHANNEL_NAME_LENGTH} characters`,
		);
		this.name = "InvalidChannelNameError";
	}
}

export class RealtimeMessageTooLargeError extends Error {
	constructor(channel: string, bytes: number) {
		super(
			`the message on the channel ${quote(channel)} has ${bytes} bytes as JSON, at most ${MAX_NOTIFICATION_BYTES} fit`,
		);
		this.name = "RealtimeMessageTooLargeError";
	}
}

export class RealtimePublishedByQueryError extends Error {
	constructor(operation: string) {
		super(
			`the query ${quote(operation)} published a realtime message; only a mutation publishes them`,
		);
		this.name = "RealtimePublishedByQueryError";
	}
}

/** Whether `channel` names a channel of a plugin: `<plugin>.<name>`. */
export function isQualifiedChannelName(channel: string): boolean {
	return (
		channel.length <= MAX_QUALIFIED_CHANNEL_NAME_LENGTH &&
		QUALIFIED_CHANNEL_NAME.test(channel)
	);
}

export const committedMessageSchema = z.object({
	workspace: z.string(),
	channel: z.string(),
	payload: z.json(),
});

export type CommittedMessage = {
	readonly workspace: string;
	readonly channel: string;
	readonly payload: JsonValue;
};

export type RealtimeCall = {
	readonly plugin: string;
	readonly workspace: string;
	readonly operation: string;
	readonly kind: OperationKind;
};

const CAN_PUBLISH: Record<OperationKind, boolean> = {
	query: false,
	mutation: true,
};

/**
 * The channels of the plugin of a call. A message goes out as a Postgres
 * notification in the transaction of the mutation, so Postgres sends it on
 * commit and drops it on a rollback, also of a savepoint.
 */
export function realtimeOf(sql: Sql, call: RealtimeCall): Realtime {
	return {
		publish: async (name, payload) => {
			if (!CAN_PUBLISH[call.kind])
				throw new RealtimePublishedByQueryError(call.operation);
			if (name.length > MAX_CHANNEL_NAME_LENGTH || !CHANNEL_NAME.test(name))
				throw new InvalidChannelNameError(name);
			const message: CommittedMessage = {
				workspace: call.workspace,
				channel: `${call.plugin}.${name}`,
				payload,
			};
			const notification = JSON.stringify(message);
			const bytes = Buffer.byteLength(notification);
			if (bytes > MAX_NOTIFICATION_BYTES)
				throw new RealtimeMessageTooLargeError(message.channel, bytes);
			await sql`SELECT pg_notify(${MESSAGE_NOTIFICATIONS}, ${notification})`;
		},
	};
}

/**
 * Whose access to the channels ended: an actor's in a workspace, everyone's
 * in a workspace, or an actor's in every workspace.
 */
export type Revocation =
	| {
			readonly kind: "membership";
			readonly workspace: string;
			readonly actor: Actor;
	  }
	| { readonly kind: "workspace"; readonly workspace: string }
	| { readonly kind: "actor"; readonly actor: Actor };

const actorSchema = z.object({ kind: z.enum(ACTOR_KINDS), id: z.string() });

export const revocationSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("membership"),
		workspace: z.string(),
		actor: actorSchema,
	}),
	z.object({ kind: z.literal("workspace"), workspace: z.string() }),
	z.object({ kind: z.literal("actor"), actor: actorSchema }),
]) satisfies z.ZodType<Revocation>;

/**
 * Ends the subscriptions the revocation covers once the transaction of `sql`
 * commits. Every mutation of the core that takes away access to a workspace
 * calls it.
 */
export async function revokeChannelAccess(
	sql: Sql,
	revocation: Revocation,
): Promise<void> {
	await sql`SELECT pg_notify(${REVOCATION_NOTIFICATIONS}, ${JSON.stringify(revocation)})`;
}
