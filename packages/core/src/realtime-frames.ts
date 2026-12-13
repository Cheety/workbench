import {
	ACTOR_KINDS,
	isActorId,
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

export const DOCUMENT_REFUSALS = [
	"invalid_object",
	"invalid_state_vector",
	"workspace_not_found",
	"workspace_outside_token_scope",
	"too_many_documents",
	"access_check_overtaken",
	"document_not_found",
	"document_not_open",
	"invalid_update",
	"document_full",
	"missing_right",
	"document_replaced",
] as const;

export type DocumentRefusal = (typeof DOCUMENT_REFUSALS)[number];

export const MAX_DOCUMENTS_PER_CONNECTION = 100;

export const MAX_CLIENT_FRAME_BYTES = 512 * 1024;

export function fitsClientFrame(frame: ClientFrame): boolean {
	const bytes = new TextEncoder().encode(JSON.stringify(frame)).byteLength;
	return bytes <= MAX_CLIENT_FRAME_BYTES;
}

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

// `documentId` names the stored document a frame belongs to; a restored
// Snapshot replaces it by another (ADR-0081). It stays optional so that frames
// of a shell or instance from before it still parse.
export type ClientFrame =
	| ({ readonly type: "subscribe" } & AddressedChannel)
	| ({ readonly type: "unsubscribe" } & AddressedChannel)
	| ({ readonly type: "enter" } & AddressedObject & PresenceState)
	| ({ readonly type: "leave" } & AddressedObject)
	| ({
			readonly type: "open_document";
			readonly stateVector: string;
			readonly documentId?: string;
	  } & AddressedObject)
	| ({
			readonly type: "edit_document";
			readonly update: string;
			readonly documentId?: string;
	  } & AddressedObject)
	| ({ readonly type: "close_document" } & AddressedObject);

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
	  } & AddressedObject)
	| ({
			readonly type: "document_opened";
			readonly update: string;
			readonly stateVector: string;
			readonly editable: boolean;
			readonly documentId?: string;
	  } & AddressedObject)
	| ({
			readonly type: "document_edited";
			readonly update: string;
	  } & AddressedObject)
	| ({
			readonly type: "document_refused";
			readonly reason: DocumentRefusal;
	  } & AddressedObject)
	| ({
			readonly type: "document_ended";
			readonly reason: RealtimeEnd;
	  } & AddressedObject);

const addressed = { workspace: z.string(), channel: z.string() };

const objectRefSchema = z.object({
	plugin: z.string(),
	type: z.string(),
	id: z.string(),
});

const addressedObject = { workspace: z.string(), object: objectRefSchema };

const actorSchema = z.object({
	kind: z.enum(ACTOR_KINDS),
	id: z.string().refine(isActorId),
});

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
	z.object({
		type: z.literal("open_document"),
		...addressedObject,
		stateVector: z.base64(),
		documentId: z.string().exactOptional(),
	}),
	z.object({
		type: z.literal("edit_document"),
		...addressedObject,
		update: z.base64(),
		documentId: z.string().exactOptional(),
	}),
	z.object({ type: z.literal("close_document"), ...addressedObject }),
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
	z.object({
		type: z.literal("document_opened"),
		...addressedObject,
		update: z.base64(),
		stateVector: z.base64(),
		editable: z.boolean(),
		documentId: z.string().exactOptional(),
	}),
	z.object({
		type: z.literal("document_edited"),
		...addressedObject,
		update: z.base64(),
	}),
	z.object({
		type: z.literal("document_refused"),
		...addressedObject,
		reason: z.enum(DOCUMENT_REFUSALS),
	}),
	z.object({
		type: z.literal("document_ended"),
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

export function base64Of(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

export function bytesOfBase64(base64: string): Uint8Array {
	return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}
