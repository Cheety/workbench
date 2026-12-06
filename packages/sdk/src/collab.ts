import type { Doc } from "yjs";
import { defineEvent } from "./event.ts";
import type { ObjectKey } from "./object.ts";
import type { Schema } from "./operation.ts";

export type { Doc as CollabDoc } from "yjs";

/**
 * The rights of the calling plugin that a member's role needs to open a
 * collab document (`read`) and to change it (`edit`), as for an operation.
 */
export type CollabRights = {
	readonly read: string;
	readonly edit: string;
};

export type Collab = {
	/**
	 * Binds a collab document to an object of the calling plugin that is
	 * registered in the workspace of the call; a member of the workspace whose
	 * role grants `rights.read` can then open it over the realtime WebSocket,
	 * and change it if the role also grants `rights.edit`. Binding a bound
	 * object again only replaces its rights. Only a mutation binds; throws if
	 * the object is not registered in the workspace or a right is not one the
	 * plugin's operations require.
	 */
	bind(object: ObjectKey, rights: CollabRights): Promise<void>;
};

export type CollabReader = {
	/**
	 * The current state of the collab document bound to an object of the
	 * subscribing plugin in the workspace of the event, as a Yjs document of
	 * its own, or `null` once no document is bound to the object.
	 */
	findDocument(object: ObjectKey): Promise<Doc | null>;
};

export type CollabDocumentChangedPayload = ObjectKey;

const collabDocumentChangedPayload: Schema<CollabDocumentChangedPayload> = {
	"~standard": {
		version: 1,
		vendor: "workbench",
		validate: (value) => {
			if (
				typeof value !== "object" ||
				value === null ||
				!("type" in value) ||
				!("id" in value) ||
				typeof value.type !== "string" ||
				typeof value.id !== "string" ||
				value.type === "" ||
				value.id === ""
			)
				return {
					issues: [{ message: "must name the type and id of the object" }],
				};
			return { value: { type: value.type, id: value.id } };
		},
	},
};

/**
 * The core stored an edit of a collab document. Only the plugin that bound
 * the document receives it, with the object of the document as payload.
 */
export const collabDocumentChanged = defineEvent({
	plugin: "core",
	name: "CollabDocumentChanged",
	version: 1,
	payload: collabDocumentChangedPayload,
});
