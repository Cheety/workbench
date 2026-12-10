import type { Doc } from "yjs";
import { defineEvent } from "./event.ts";
import type { ObjectKey } from "./object.ts";
import type { Schema } from "./operation.ts";

export type { Doc as CollabDoc } from "yjs";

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

export const collabDocumentChanged = defineEvent({
	plugin: "core",
	name: "CollabDocumentChanged",
	version: 1,
	payload: collabDocumentChangedPayload,
});
