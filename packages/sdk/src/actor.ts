import type { ActorId } from "./actor-id.ts";

export const ACTOR_KINDS = ["user", "service_account"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export type Actor = {
	readonly kind: ActorKind;
	readonly id: ActorId;
};
