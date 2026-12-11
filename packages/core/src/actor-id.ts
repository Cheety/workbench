import {
	type Actor,
	type ActorId,
	type ActorKind,
	isActorId,
} from "@workbench/sdk";
import { z } from "zod";

const CORE_ACTOR_ID = "core";

/**
 * Whether `value` is a UUID `ActorId` of a user or service account, excluding
 * the reserved `core` ID.
 */
export function isUuidActorId(value: unknown): value is ActorId {
	return value !== CORE_ACTOR_ID && isActorId(value);
}

/**
 * An actor as a caller names it. Its ID is a string, not an `ActorId`:
 * `core.grantMembership`, `core.revokeMembership`, and `operation-harness.ts`
 * take the ID their caller gives, whether or not an actor has that ID.
 */
export type NamedActor = {
	readonly kind: ActorKind;
	readonly id: string;
};

/** An actor ID the core reads back: from a row or from its own notification. */
export const actorIdSchema = z.string().refine(isActorId);

/**
 * The ID of a user or service account in the input of an operation or in the
 * config. Narrower than `ActorId`: only a UUID of RFC 9562, which is what
 * these inputs accepted before the ID had a type of its own.
 */
export const actorIdInputSchema = z.uuid().refine(isActorId);

export function isSameActor(left: Actor, right: Actor): boolean {
	return left.kind === right.kind && left.id === right.id;
}
