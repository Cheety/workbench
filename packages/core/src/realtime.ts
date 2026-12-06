import {
	ACTOR_KINDS,
	type Actor,
	type JsonValue,
	type ObjectPresence,
	type ObjectRef,
	type OperationKind,
	type Realtime,
	type Sql,
} from "@workbench/sdk";
import { z } from "zod";
import { objectKey } from "./object-register.ts";
import { isPluginId, PLUGIN_ID_PATTERN } from "./plugin-id.ts";
import { quote } from "./quote.ts";

export const MESSAGE_NOTIFICATIONS = "workbench_realtime_messages";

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

export class InvalidPresenceObjectError extends Error {
	constructor(object: ObjectRef) {
		super(
			`the object ${quote(JSON.stringify(object))} must name a plugin by its ID, a type in camelCase and an id`,
		);
		this.name = "InvalidPresenceObjectError";
	}
}

export function isQualifiedChannelName(channel: string): boolean {
	return (
		channel.length <= MAX_QUALIFIED_CHANNEL_NAME_LENGTH &&
		QUALIFIED_CHANNEL_NAME.test(channel)
	);
}

export function isValidObjectRef(object: ObjectRef): boolean {
	return isPluginId(object.plugin) && objectKey.safeParse(object).success;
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

export type PresenceLookup = (
	workspace: string,
	object: ObjectRef,
) => readonly ObjectPresence[];

export function realtimeOf(
	sql: Sql,
	call: RealtimeCall,
	presenceIn: PresenceLookup,
): Realtime {
	return {
		presence: async (object) => {
			if (!isValidObjectRef(object))
				throw new InvalidPresenceObjectError(object);
			return presenceIn(call.workspace, object);
		},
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

export async function revokeChannelAccess(
	sql: Sql,
	revocation: Revocation,
): Promise<void> {
	await sql`SELECT pg_notify(${REVOCATION_NOTIFICATIONS}, ${JSON.stringify(revocation)})`;
}
