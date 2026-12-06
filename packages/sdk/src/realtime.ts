import type { ObjectRef } from "./object.ts";
import type { Actor } from "./operation.ts";

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

export type PresenceState = {
	readonly cursor: JsonValue;
	readonly selection: JsonValue;
};

export type ObjectPresence = PresenceState & {
	readonly actor: Actor;
};

export type Realtime = {
	publish(channel: string, payload: JsonValue): Promise<void>;
	/**
	 * The clients present in the object of the operation's workspace right now,
	 * each with its actor, cursor and selection, in the order they entered.
	 * Empty while nobody is present. Reads only; presence is entered, updated
	 * and left by clients. Rejects, failing the operation with `internal_error`,
	 * if the object is not of the form clients may enter.
	 */
	presence(object: ObjectRef): Promise<readonly ObjectPresence[]>;
};
