import { type ActorKind, isActorId } from "@workbench/sdk";
import { z } from "zod";

/**
 * An actor as a caller or a row names it. Its ID is a string, not an
 * `ActorId`: `core.grantMembership` and `core.revokeMembership` take the ID
 * their caller gives and a job row names its triggering actor in a text
 * column, whether or not an actor has that ID.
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
