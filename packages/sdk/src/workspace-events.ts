import { defineEvent } from "./event.ts";
import type { Schema } from "./operation.ts";

export type WorkspaceDeletedPayload = {
	readonly workspace: string;
};

const workspaceDeletedPayload: Schema<WorkspaceDeletedPayload> = {
	"~standard": {
		version: 1,
		vendor: "workbench",
		validate: (value) => {
			if (
				typeof value !== "object" ||
				value === null ||
				!("workspace" in value) ||
				typeof value.workspace !== "string" ||
				value.workspace === ""
			)
				return {
					issues: [{ message: "must name the workspace", path: ["workspace"] }],
				};
			return { value: { workspace: value.workspace } };
		},
	},
};

export const workspaceDeleted = defineEvent({
	plugin: "core",
	name: "WorkspaceDeleted",
	version: 1,
	payload: workspaceDeletedPayload,
});
