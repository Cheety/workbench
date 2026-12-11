import type { Actor } from "./actor.ts";
import type { ObjectRef } from "./object.ts";

export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

/**
 * Cursor and selection a client publishes in an object; `{ cursor, selection }`
 * must serialize to at most 512 UTF-8 bytes of JSON or the instance refuses
 * the update.
 */
export type PresenceState = {
	readonly cursor: JsonValue;
	readonly selection: JsonValue;
};

export type ObjectPresence = PresenceState & {
	readonly actor: Actor;
};

/**
 * The most bytes a realtime message may have as JSON, together with its
 * workspace and its channel `<plugin>.<channel>`.
 */
export const MAX_REALTIME_MESSAGE_BYTES = 7_999;

export class RealtimeMessageTooLargeError extends Error {
	constructor(channel: string, bytes: number) {
		super(
			`the message on the channel ${JSON.stringify(channel)} has ${bytes} bytes as JSON, at most ${MAX_REALTIME_MESSAGE_BYTES} fit`,
		);
		this.name = "RealtimeMessageTooLargeError";
	}
}

export type Realtime = {
	/**
	 * Sends the payload to the clients on the channel of the calling plugin in
	 * the workspace, once the mutation commits. Throws
	 * `RealtimeMessageTooLargeError`, before anything is sent, if the message
	 * exceeds `MAX_REALTIME_MESSAGE_BYTES`. Also throws if a query calls it or
	 * if the channel is not a name of lowercase letters and digits with single
	 * `-`, `.` or `_` between them, at most 100 characters; these are defects
	 * of the plugin, their errors are not exported. Uncaught, each fails the
	 * call with `internal_error`.
	 */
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
