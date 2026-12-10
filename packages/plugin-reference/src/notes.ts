import {
	ACTOR_KINDS,
	type AccessedObject,
	collabDocumentChanged,
	defineEventSubscription,
	defineOperation,
	defineRight,
	defineSetting,
	isActorId,
	isWorkspaceId,
	type OperationContext,
	workspaceDeleted,
} from "@workbench/sdk";
import { z } from "zod";
import {
	LIST_NOTES,
	MAX_NOTE_TITLE_LENGTH,
	NOTE_BODY_TEXT,
	NOTE_OBJECT_TYPE,
	NOTES_CHANNEL,
	type Note,
	type NotesChanged,
	note,
	noteCreated,
	noteList,
	noteTemplate,
	noteTemplates,
} from "./contract/index.ts";

const MAX_LISTED_NOTES = 100;

const noteTitle = z.string().trim().min(1).max(MAX_NOTE_TITLE_LENGTH);

const noteRow = z.object({
	id: z.string(),
	title: z.string(),
	created_at: z.date(),
});

function noteOf(row: z.infer<typeof noteRow>): Note {
	return {
		id: row.id,
		title: row.title,
		createdAt: row.created_at.toISOString(),
	};
}

function announceChange(
	ctx: OperationContext,
	change: NotesChanged,
): Promise<void> {
	return ctx.realtime.publish(NOTES_CHANNEL, change);
}

export const noteOrder = defineSetting({
	key: "noteOrder",
	schema: z.enum(["newestFirst", "oldestFirst"]),
	levels: ["instance", "workspace", "user"],
	default: "newestFirst",
});

export const noteCreate = defineRight({
	name: "workbench/reference.note.create",
	defaultRoles: ["owner", "editor"],
});

export const noteRead = defineRight({
	name: "workbench/reference.note.read",
	defaultRoles: ["owner", "editor", "viewer"],
});

export const noteEdit = defineRight({
	name: "workbench/reference.note.edit",
	defaultRoles: ["owner", "editor"],
});

export const createNote = defineOperation({
	name: "createNote",
	kind: "mutation",
	target: "workspace",
	right: noteCreate.name,
	input: z.object({ title: noteTitle }),
	output: note,
	execute: async ({ title }, ctx) => {
		const [row] = await ctx.sql`
			INSERT INTO notes (id, workspace_id, title, created_at, holder_kind, holder_id, has_document)
			VALUES (${ctx.newId()}, ${ctx.workspace}, ${title}, ${ctx.now()}, ${ctx.actor.kind}, ${ctx.actor.id}, true)
			RETURNING id, title, created_at`;
		const created = noteOf(noteRow.parse(row));
		await ctx.objects.register([
			{ type: NOTE_OBJECT_TYPE, id: created.id, title: created.title },
		]);
		await ctx.collab.bind(
			{ type: NOTE_OBJECT_TYPE, id: created.id },
			{ read: noteRead.name, edit: noteEdit.name },
		);
		await ctx.publish(noteCreated, { noteId: created.id });
		await announceChange(ctx, { noteId: created.id });
		return created;
	},
});

export const listNotes = defineOperation({
	name: LIST_NOTES,
	kind: "query",
	target: "workspace",
	right: noteRead.name,
	input: z.object({ limit: z.number().int().min(1).max(MAX_LISTED_NOTES) }),
	output: noteList,
	execute: async ({ limit }, ctx) => {
		const rows =
			(await ctx.readSetting(noteOrder)) === "oldestFirst"
				? await ctx.sql`
					SELECT id, title, created_at FROM notes
					WHERE workspace_id = ${ctx.workspace}
					ORDER BY created_at ASC, id ASC
					LIMIT ${limit}`
				: await ctx.sql`
					SELECT id, title, created_at FROM notes
					WHERE workspace_id = ${ctx.workspace}
					ORDER BY created_at DESC, id DESC
					LIMIT ${limit}`;
		return { notes: z.array(noteRow).parse(rows).map(noteOf) };
	},
});

export const listNoteTemplates = defineOperation({
	name: "listNoteTemplates",
	kind: "query",
	target: "workspace",
	right: noteRead.name,
	input: z.object({}),
	output: z.object({
		templates: z.array(noteTemplate.extend({ plugin: z.string() })),
	}),
	execute: async (_input, ctx) => ({
		templates: (await ctx.contributionsTo(noteTemplates)).map(
			({ plugin, value }) => ({ plugin, ...value }),
		),
	}),
});

const accessedNoteRow = z.object({
	workspace_id: z.string().refine(isWorkspaceId),
	holder_kind: z.enum(ACTOR_KINDS).nullable(),
	holder_id: z.string().refine(isActorId).nullable(),
});

function accessedNoteOf(row: z.infer<typeof accessedNoteRow>): AccessedObject {
	return {
		workspace: row.workspace_id,
		holder:
			row.holder_kind === null || row.holder_id === null
				? null
				: { kind: row.holder_kind, id: row.holder_id },
	};
}

export const renameNote = defineOperation({
	name: "renameNote",
	kind: "mutation",
	target: "object",
	right: noteEdit.name,
	input: z.object({ noteId: z.guid(), title: noteTitle }),
	output: note,
	execute: async ({ noteId, title }, ctx) => {
		const [found] = await ctx.sql`
			SELECT workspace_id, holder_kind, holder_id FROM notes
			WHERE id = ${noteId}
			FOR UPDATE`;
		ctx.auth.requireAccess(
			found === undefined
				? undefined
				: accessedNoteOf(accessedNoteRow.parse(found)),
		);
		const [row] = await ctx.sql`
			UPDATE notes SET title = ${title}
			WHERE id = ${noteId}
			RETURNING id, title, created_at`;
		const renamed = noteOf(noteRow.parse(row));
		await ctx.objects.register([
			{ type: NOTE_OBJECT_TYPE, id: renamed.id, title: renamed.title },
		]);
		await announceChange(ctx, { noteId: renamed.id });
		return renamed;
	},
});

export const removeNotesOfDeletedWorkspace = defineEventSubscription({
	event: workspaceDeleted,
	handle: async (event, ctx) => {
		await ctx.sql`DELETE FROM notes WHERE workspace_id = ${event.payload.workspace}`;
	},
});

export const projectNoteBody = defineEventSubscription({
	event: collabDocumentChanged,
	handle: async ({ payload, workspace }, ctx) => {
		if (payload.type !== NOTE_OBJECT_TYPE) return;
		const document = await ctx.collab.findDocument(payload);
		if (document === null) return;
		await ctx.sql`
			UPDATE notes SET body = ${document.getText(NOTE_BODY_TEXT).toString()}
			WHERE id = ${payload.id} AND workspace_id = ${workspace}`;
	},
});
