import { noteTemplates } from "@workbench/plugin-reference/contract";
import {
	contribute,
	DATABASE_CAPABILITY,
	defineLinkType,
	definePlugin,
} from "@workbench/sdk";
import { DERIVED_FROM } from "./contract/index.ts";
import {
	createTask,
	removeTask,
	suggestNoteTitle,
	taskEdit,
	taskRead,
} from "./tasks.ts";

export default definePlugin({
	manifest: {
		name: "workbench/tasks",
		capabilities: [DATABASE_CAPABILITY],
	},
	rights: [taskEdit, taskRead],
	operations: [createTask, removeTask, suggestNoteTitle],
	linkTypes: [defineLinkType({ name: DERIVED_FROM })],
	contributions: [
		contribute(noteTemplates, { key: "task-list", title: "Open tasks" }),
	],
});
