import {
	ACTOR_KINDS,
	type JsonValue,
	type ObjectPresence,
	type ObjectRef,
	type PresenceState,
} from "@workbench/sdk";
import { z } from "zod";

export const SUBSCRIPTION_REFUSALS = [
	"invalid_channel",
	"workspace_not_found",
	"workspace_outside_token_scope",
	"too_many_subscriptions",
	"access_check_overtaken",
] as const;

export type SubscriptionRefusal = (typeof SUBSCRIPTION_REFUSALS)[number];

export const PRESENCE_REFUSALS = [
	"invalid_object",
	"workspace_not_found",
	"workspace_outside_token_scope",
	"too_many_presences",
	"access_check_overtaken",
	"object_full",
	"state_too_large",
	"too_many_presences_of_actor",
] as const;

export type PresenceRefusal = (typeof PRESENCE_REFUSALS)[number];

export const MAX_PRESENCES_PER_CONNECTION = 100;

export const REALTIME_ENDS = ["access_revoked", "interrupted"] as const;

export type RealtimeEnd = (typeof REALTIME_ENDS)[number];

export type AddressedChannel = {
	readonly workspace: string;
	readonly channel: string;
};

export type AddressedObject = {
	readonly workspace: string;
	readonly object: ObjectRef;
};

export type ClientFrame =
	| ({ readonly type: "subscribe" } & AddressedChannel)
	| ({ readonly type: "unsubscribe" } & AddressedChannel)
	| ({ readonly type: "enter" } & AddressedObject & PresenceState)
	| ({ readonly type: "leave" } & AddressedObject);

export type ServerFrame =
	| ({ readonly type: "subscribed" } & AddressedChannel)
	| ({
			readonly type: "refused";
			readonly reason: SubscriptionRefusal;
	  } & AddressedChannel)
	| ({
			readonly type: "message";
			readonly payload: JsonValue;
	  } & AddressedChannel)
	| ({
			readonly type: "ended";
			readonly reason: RealtimeEnd;
	  } & AddressedChannel)
	| ({
			readonly type: "presence";
			readonly present: readonly ObjectPresence[];
	  } & AddressedObject)
	| ({
			readonly type: "presence_refused";
			readonly reason: PresenceRefusal;
	  } & AddressedObject)
	| ({
			readonly type: "presence_ended";
			readonly reason: RealtimeEnd;
	  } & AddressedObject);

const addressed = { workspace: z.string(), channel: z.string() };

const objectRefSchema = z.object({
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
});

const addressedObject = { workspace: z.string(), object: objectRefSchema };

const actorSchema = z.object({ kind: z.enum(ACTOR_KINDS), id: z.string() });

const objectPresenceSchema = z.object({
	actor: actorSchema,
	cursor: z.json(),
	selection: z.json(),
});

export const clientFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("subscribe"), ...addressed }),
	z.object({ type: z.literal("unsubscribe"), ...addressed }),
	z.object({
		type: z.literal("enter"),
		...addressedObject,
		cursor: z.json(),
		selection: z.json(),
	}),
	z.object({ type: z.literal("leave"), ...addressedObject }),
]) satisfies z.ZodType<ClientFrame>;

export const serverFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("subscribed"), ...addressed }),
	z.object({
		type: z.literal("refused"),
		...addressed,
		reason: z.enum(SUBSCRIPTION_REFUSALS),
	}),
	z.object({ type: z.literal("message"), ...addressed, payload: z.json() }),
	z.object({
		type: z.literal("ended"),
		...addressed,
		reason: z.enum(REALTIME_ENDS),
	}),
	z.object({
		type: z.literal("presence"),
		...addressedObject,
		present: z.array(objectPresenceSchema),
	}),
	z.object({
		type: z.literal("presence_refused"),
		...addressedObject,
		reason: z.enum(PRESENCE_REFUSALS),
	}),
	z.object({
		type: z.literal("presence_ended"),
		...addressedObject,
		reason: z.enum(REALTIME_ENDS),
	}),
]) satisfies z.ZodType<ServerFrame>;

export function channelKeyOf({ workspace, channel }: AddressedChannel): string {
	return `${workspace} ${channel}`;
}

export function objectKeyOf({
	workspace,
	object: { plugin, type, id },
}: AddressedObject): string {
	return JSON.stringify([workspace, plugin, type, id]);
}
