/** A value that JSON represents as it is. */
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };

/**
 * The channels of the calling plugin. A channel belongs to a plugin and a
 * workspace and is named `<plugin>.<name>`, such as
 * `acme/ledger.entries`; the core lets a client subscribe to it only
 * while its actor is a member of the workspace.
 */
export type Realtime = {
	/**
	 * Sends `payload` to every subscriber of the channel `<plugin>.<channel>`
	 * of the workspace of the call, once the mutation commits; nothing if it
	 * rolls back. Only the subscribers connected at that moment receive it,
	 * each at most once, and the same payload on the same channel twice in one
	 * mutation arrives once: a client loads the state after its subscription
	 * is confirmed and takes a message as the reason to load again.
	 *
	 * `channel` consists of lowercase letters and digits, single hyphens, dots
	 * or underscores between them, at most 100 characters. The message, as
	 * JSON with workspace and channel, has at most 7,999 bytes.
	 *
	 * Throws `InvalidChannelNameError` for another name,
	 * `RealtimeMessageTooLargeError` for a larger message and
	 * `RealtimePublishedByQueryError` in a query; the operation then fails.
	 */
	publish(channel: string, payload: JsonValue): Promise<void>;
};
