export type TaskId = string;

export type Task = {
	readonly id: TaskId;
	readonly title: string;
	readonly createdAt: string;
};

export const TASK_OBJECT_TYPE = "task";

export const DERIVED_FROM = "workbench/tasks.derived-from";
