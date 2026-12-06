import type { CollabDoc } from "../collab.ts";
import type { ObjectRef } from "../object.ts";
import type { ObjectPresence, PresenceState } from "../realtime.ts";

export type { CollabDoc } from "../collab.ts";
export type { ObjectRef } from "../object.ts";
export type { ObjectPresence, PresenceState } from "../realtime.ts";

export type ChannelListener = {
	readonly onSubscribed: () => void;
	readonly onMessage: (payload: unknown) => void;
};

export type PresenceSession = {
	readonly update: (state: PresenceState) => void;
	readonly leave: () => void;
};

export type PresenceListener = (present: readonly ObjectPresence[]) => void;

/**
 * What the shell tells a view about a collab document it opened: `opened`
 * each time the document is in step with the instance, `read_only` instead
 * when the role of the user does not grant editing it, so local changes stay
 * local; `refused`, `ended`
 * or `full` once the document is closed for good, after which changes stay
 * local. `full` means the instance refused the latest change because the
 * document would grow beyond its size limit, or the change was too large to
 * send in one frame; that change is not stored.
 */
export type DocumentStatus =
	| "opened"
	| "read_only"
	| "refused"
	| "ended"
	| "full";

export type DocumentSession = {
	/** The document; local changes go to the instance, those of others arrive. */
	readonly doc: CollabDoc;
	readonly close: () => void;
};

export type ShellWorkspace = {
	readonly id: string;
	readonly call: (operation: string, input: unknown) => Promise<unknown>;
	readonly subscribe: (
		channel: string,
		listener: ChannelListener,
	) => () => void;
	readonly enter: (
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceListener,
	) => PresenceSession;
	readonly openDocument: (
		object: ObjectRef,
		onStatus: (status: DocumentStatus) => void,
	) => DocumentSession;
};
