declare const actorIdBrand: unique symbol;

/**
 * The ID of an actor. A user and a service account carry a UUID in the form
 * Postgres stores, 32 hexadecimal digits in groups of 8-4-4-4-12, in either
 * case. The core itself acts under `core`, which no user or service account
 * has. `actorId` and `isActorId` are the only ways to obtain one from a
 * string.
 */
export type ActorId = string & { readonly [actorIdBrand]: true };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CORE_ACTOR_ID = "core";

export function isActorId(value: unknown): value is ActorId {
	return (
		typeof value === "string" && (value === CORE_ACTOR_ID || UUID.test(value))
	);
}

export class InvalidActorIdError extends Error {
	constructor(value: string) {
		super(
			`actor ID ${JSON.stringify(value)} must be a UUID or ${JSON.stringify(CORE_ACTOR_ID)}`,
		);
		this.name = "InvalidActorIdError";
	}
}

/** Throws `InvalidActorIdError` if the value is neither a UUID nor `core`. */
export function actorId(value: string): ActorId {
	if (!isActorId(value)) throw new InvalidActorIdError(value);
	return value;
}
