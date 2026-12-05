import { noteTemplates } from "@workbench/plugin-reference/contract";
import {
	contribute,
	DATABASE_CAPABILITY,
	defineLinkType,
	definePlugin,
	eventSubscriptionCapability,
	workspaceDeleted,
} from "@workbench/sdk";
import { DERIVED_FROM } from "./contract/index.ts";
import {
	createTask,
	removeTask,
	removeTasksOfDeletedWorkspace,
	suggestNoteTitle,
	taskEdit,
	taskRead,
} from "./tasks.ts";

export default definePlugin({
	manifest: {
		name: "workbench/tasks",
		capabilities: [
			DATABASE_CAPABILITY,
			eventSubscriptionCapability(workspaceDeleted),
		],
	},
	rights: [taskEdit, taskRead],
	operations: [createTask, removeTask, suggestNoteTitle],
	subscriptions: [removeTasksOfDeletedWorkspace],
	linkTypes: [defineLinkType({ name: DERIVED_FROM })],
	contributions: [
		contribute(noteTemplates, { key: "task-list", title: "Open tasks" }),
	],
});
