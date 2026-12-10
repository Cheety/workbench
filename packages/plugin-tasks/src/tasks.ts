import { noteTitles } from "@workbench/plugin-reference/contract";
import {
	defineEventSubscription,
	defineOperation,
	defineRight,
	isWorkspaceId,
	workspaceDeleted,
} from "@workbench/sdk";
import { z } from "zod";
import { TASK_OBJECT_TYPE, type Task } from "./contract/index.ts";

const MAX_TITLE_LENGTH = 200;

const taskTitle = z.string().trim().min(1).max(MAX_TITLE_LENGTH);

const task = z.object({
	id: z.string(),
	title: z.string(),
	createdAt: z.string(),
}) satisfies z.ZodType<Task>;

const taskRow = z.object({
	id: z.string(),
	title: z.string(),
	created_at: z.date(),
});

export const taskEdit = defineRight({
	name: "workbench/tasks.task.edit",
	defaultRoles: ["owner", "editor"],
});

export const taskRead = defineRight({
	name: "workbench/tasks.task.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

export const suggestNoteTitle = defineOperation({
	name: "suggestNoteTitle",
	kind: "query",
	target: "workspace",
	right: taskRead.name,
	input: z.object({ taskTitle: taskTitle }),
	output: z.object({ title: z.string().nullable() }),
	execute: async ({ taskTitle }, ctx) => {
		const reference = ctx
			.services(noteTitles)
			.find(({ plugin }) => plugin === noteTitles.plugin);
		return { title: reference?.service.titleFor(taskTitle) ?? null };
	},
});

export const createTask = defineOperation({
	name: "createTask",
	kind: "mutation",
	target: "workspace",
	right: taskEdit.name,
	input: z.object({ title: taskTitle }),
	output: task,
	execute: async ({ title }, ctx) => {
		const [row] = await ctx.sql`
			INSERT INTO tasks (id, workspace_id, title, created_at)
			VALUES (${ctx.newId()}, ${ctx.workspace}, ${title}, ${ctx.now()})
			RETURNING id, title, created_at`;
		const created = taskRow.parse(row);
		await ctx.objects.register([
			{ type: TASK_OBJECT_TYPE, id: created.id, title: created.title },
		]);
		return {
			id: created.id,
			title: created.title,
			createdAt: created.created_at.toISOString(),
		};
	},
});

const removedTaskRow = z.object({
	workspace_id: z.string().refine(isWorkspaceId),
});

export const removeTask = defineOperation({
	name: "removeTask",
	kind: "mutation",
	target: "object",
	right: taskEdit.name,
	input: z.object({ taskId: z.guid() }),
	output: z.object({}),
	execute: async ({ taskId }, ctx) => {
		const [found] = await ctx.sql`
			SELECT workspace_id FROM tasks WHERE id = ${taskId} FOR UPDATE`;
		ctx.auth.requireAccess(
			found === undefined
				? undefined
				: { workspace: removedTaskRow.parse(found).workspace_id, holder: null },
		);
		await ctx.sql`DELETE FROM tasks WHERE id = ${taskId}`;
		await ctx.objects.unregister([{ type: TASK_OBJECT_TYPE, id: taskId }]);
		return {};
	},
});

export const removeTasksOfDeletedWorkspace = defineEventSubscription({
	event: workspaceDeleted,
	handle: async (event, ctx) => {
		await ctx.sql`DELETE FROM tasks WHERE workspace_id = ${event.payload.workspace}`;
	},
});
