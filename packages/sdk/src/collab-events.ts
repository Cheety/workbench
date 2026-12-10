import { defineEvent } from "./event.ts";
import type { ObjectKey } from "./object.ts";
import type { Schema } from "./schema.ts";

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
