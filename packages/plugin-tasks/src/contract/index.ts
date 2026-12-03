export type TaskId = string;

export type Task = {
	readonly id: TaskId;
	readonly title: string;
	readonly createdAt: string;
};

/** The object type under which the plugin registers its tasks. */
export const TASK_OBJECT_TYPE = "task";

/** The link type from a task to the object it was derived from, such as a note. */
export const DERIVED_FROM = "workbench/tasks.derived-from";
