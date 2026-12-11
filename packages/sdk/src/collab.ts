import type { Doc } from "yjs";
import type { ObjectKey } from "./object.ts";

export type { Doc as CollabDoc } from "yjs";

/**
 * Rights of the calling plugin that a workspace member's role must grant to
 * open a collab document (`read`) and to edit it (`edit`), each a right that
 * at least one operation of the plugin requires.
 */
export type CollabRights = {
	readonly read: string;
	readonly edit: string;
};

export type Collab = {
	/**
	 * Lets clients with the rights read and edit the collaborative document of
	 * the object; a second call for the same object replaces its rights only.
	 * Throws if a query calls it, if the key of the object is invalid, if a
	 * right is none an operation of the calling plugin requires, or if the
	 * plugin has not registered the object in the workspace. These are defects
	 * of the plugin, their errors are not exported; uncaught, the call fails
	 * with `internal_error`.
	 */
	bind(object: ObjectKey, rights: CollabRights): Promise<void>;
};

export type CollabReader = {
	/**
	 * Stored state of the collab document bound to `object` of the subscribing
	 * plugin in the event's workspace as a fresh Yjs document, or `null` when
	 * none is bound there. Rejects, failing the delivery attempt, if `object` is
	 * not a valid `ObjectKey`.
	 */
	findDocument(object: ObjectKey): Promise<Doc | null>;
};
