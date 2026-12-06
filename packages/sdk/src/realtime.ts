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
};
