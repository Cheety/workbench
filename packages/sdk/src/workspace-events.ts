import { defineEvent } from "./event.ts";
import type { Schema } from "./schema.ts";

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

/**
 * Published by the core when it purges a deleted workspace after its trash
 * retention period has elapsed (not when it is first moved to the trash), so
 * plugins can delete their own data for `payload.workspace`.
 */
export const workspaceDeleted = defineEvent({
	plugin: "core",
	name: "WorkspaceDeleted",
	version: 1,
	payload: workspaceDeletedPayload,
});
