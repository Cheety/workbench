import type { Doc } from "yjs";
import { defineEvent } from "./event.ts";
import type { ObjectKey } from "./object.ts";
import type { Schema } from "./operation.ts";

export type { Doc as CollabDoc } from "yjs";

export type Collab = {
	/**
	 * Binds a collab document to an object of the calling plugin that is
	 * registered in the workspace of the call; every member of the workspace
	 * can then open and edit it over the realtime WebSocket. Binding a bound
	 * object again changes nothing. Only a mutation binds; throws if the object
	 * is not registered in the workspace.
	 */
	bind(object: ObjectKey): Promise<void>;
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
