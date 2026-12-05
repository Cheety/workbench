import type { JsonValue } from "@workbench/sdk";
import { z } from "zod";

/** Why the core refuses a subscription. */
export const SUBSCRIPTION_REFUSALS = [
	"invalid_channel",
	"workspace_not_found",
	"workspace_outside_token_scope",
	"too_many_subscriptions",
	"access_check_overtaken",
] as const;

export type SubscriptionRefusal = (typeof SUBSCRIPTION_REFUSALS)[number];

/** Why the core ends a subscription. */
export const SUBSCRIPTION_ENDS = ["access_revoked", "interrupted"] as const;

export type SubscriptionEnd = (typeof SUBSCRIPTION_ENDS)[number];

/** A channel of a workspace, as a frame in either direction names it. */
export type AddressedChannel = {
	readonly workspace: string;
	readonly channel: string;
};

/** What a client sends the core over its WebSocket. */
export type ClientFrame =
	| ({ readonly type: "subscribe" } & AddressedChannel)
	| ({ readonly type: "unsubscribe" } & AddressedChannel);

/** What the core sends a connected client. */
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
			readonly reason: SubscriptionEnd;
	  } & AddressedChannel);

const addressed = { workspace: z.string(), channel: z.string() };

export const clientFrameSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("subscribe"), ...addressed }),
	z.object({ type: z.literal("unsubscribe"), ...addressed }),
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
		reason: z.enum(SUBSCRIPTION_ENDS),
	}),
]) satisfies z.ZodType<ServerFrame>;

/** Identifies a channel of a workspace among those of one connection. */
export function channelKeyOf({ workspace, channel }: AddressedChannel): string {
	return `${workspace} ${channel}`;
}
