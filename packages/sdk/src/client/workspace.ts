import type { CollabDoc } from "../collab.ts";
import type { ObjectRef } from "../object.ts";
import type { OperationName } from "../operation-name.ts";
import type { ObjectPresence, PresenceState } from "../realtime.ts";
import type { WorkspaceId } from "../workspace-id.ts";

export type { CollabDoc } from "../collab.ts";
export type { ObjectRef } from "../object.ts";
export type { ObjectPresence, PresenceState } from "../realtime.ts";

export type ChannelSubscriber = {
	/**
	 * Called once the subscription is active, and again whenever the shell
	 * resubscribes after a lost connection: load current state here so every
	 * later `onMessage` is newer.
	 */
	readonly onSubscribed: () => void;
	/** Called with a message published on the channel, usually the cue to reload. */
	readonly onMessage: (payload: unknown) => void;
};

export type PresenceSession = {
	/**
	 * Sends an updated cursor and selection; ignored once `leave()` was called or
	 * the session ended (by revoked access or by any entry refusal other than an
	 * oversized state).
	 */
	readonly update: (state: PresenceState) => void;
	/** Leaves the object for this session, notifying the instance once the last session on the connection leaves. */
	readonly leave: () => void;
};

export type PresenceObserver = (present: readonly ObjectPresence[]) => void;

/**
 * State of an opened collab document reported by `ShellWorkspace.openDocument`:
 * `"opened"` each time the document is synchronized and editable (or
 * `"read_only"` when the user's role lacks the edit right, so local edits stay
 * local); `"refused"`, `"ended"` or `"full"` once synchronization stops for
 * good, after which changes stay local. `"full"` means the latest change was
 * not stored because the document would exceed its size limit or the change
 * exceeded a single realtime frame.
 */
export type DocumentStatus =
	| "opened"
	| "read_only"
	| "refused"
	| "ended"
	| "full";

export type DocumentSession = {
	/**
	 * Shared Yjs document; local edits sync to the instance and remote edits arrive while open.
	 * The shell replaces it by a new one holding the stored state, and reports `"opened"` or
	 * `"read_only"` again, once the instance replaced the stored document, as a restored
	 * Snapshot does (ADR-0081); edits to the replaced one are dropped. Read it anew on each status.
	 */
	readonly doc: CollabDoc;
	/** Ends this session, closing the document on the connection once no other session holds it open. */
	readonly close: () => void;
};

/** The shown workspace as plugin views access it through `useShownWorkspace()`. */
export type ShellWorkspace = {
	readonly id: WorkspaceId;
	/**
	 * Calls the operation `<plugin>.<name>` (or `core.<name>`) on this workspace
	 * as the signed-in user and resolves with its output; rejects if it fails.
	 */
	readonly call: (operation: OperationName, input: unknown) => Promise<unknown>;
	/**
	 * Subscribes to the channel `<plugin>.<name>` of this workspace while the
	 * user is an active member, resubscribing across reconnects; returns the
	 * function that ends the subscription.
	 */
	readonly subscribe: (
		channel: string,
		listener: ChannelSubscriber,
	) => () => void;
	/**
	 * Enters `object` with `initial` cursor and selection. `onPresence` receives
	 * every client present in the object; once it has received a presence list,
	 * it receives `[]` whenever that known presence is cleared (disconnect,
	 * interruption, an oversized state update, entry refusal or revoked access).
	 * The shell re-enters across reconnects and interruptions and keeps the
	 * session active after an oversized state so a smaller `update()` is still
	 * sent, whereas any other entry refusal or revoked access ends the session
	 * permanently.
	 */
	readonly enter: (
		object: ObjectRef,
		initial: PresenceState,
		onPresence: PresenceObserver,
	) => PresenceSession;
	/**
	 * Opens the collab document bound to `object` in this workspace,
	 * resynchronizing across reconnects until `close()` is called or `onStatus`
	 * reports `"refused"`, `"ended"` or `"full"`.
	 */
	readonly openDocument: (
		object: ObjectRef,
		onStatus: (status: DocumentStatus) => void,
	) => DocumentSession;
};
