import {
	DATABASE_CAPABILITY,
	defineLinkType,
	definePlugin,
} from "@workbench/sdk";
import { DERIVED_FROM } from "./contract/index.ts";
import { createTask, removeTask, taskEdit } from "./tasks.ts";

export default definePlugin({
	manifest: {
		name: "workbench/tasks",
		capabilities: [DATABASE_CAPABILITY],
	},
	rights: [taskEdit],
	operations: [createTask, removeTask],
	linkTypes: [defineLinkType({ name: DERIVED_FROM })],
});
