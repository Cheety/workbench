import { defineJob, defineOperation, defineRight } from "@workbench/sdk";
import { z } from "zod";
import { NOTE_OBJECT_TYPE, REFERENCE_PLUGIN } from "./contract/index.ts";
import { noteEdit, noteRead } from "./notes.ts";

const BIND_NOTE_DOCUMENTS = "bindNoteDocuments";

const NOTES_PER_BATCH = 100;

const noteWithoutDocument = z.object({ id: z.string(), title: z.string() });

export const noteDocumentBind = defineRight({
	name: "workbench/reference.note.bind-documents",
	defaultRoles: ["owner"],
});

export const bindRemainingNoteDocuments = defineJob({
	name: "bindRemainingNoteDocuments",
	payload: z.object({}),
	maxAttempts: 5,
	run: async (job, ctx) => {
		await ctx.invoke(`${REFERENCE_PLUGIN}.${BIND_NOTE_DOCUMENTS}`, {
			workspace: job.workspace,
			input: {},
		});
	},
});

export const bindNoteDocuments = defineOperation({
	name: BIND_NOTE_DOCUMENTS,
	kind: "mutation",
	target: "workspace",
	right: noteDocumentBind.name,
	input: z.object({}),
	output: z.object({ bound: z.number().int(), continuing: z.boolean() }),
	execute: async (_input, ctx) => {
		// Locking in id order keeps two concurrent calls from deadlocking; a row
		// another call has bound meanwhile drops out once its lock is released.
		const rows = await ctx.sql`
			SELECT id, title FROM notes
			WHERE workspace_id = ${ctx.workspace} AND NOT has_document
			ORDER BY id
			LIMIT ${NOTES_PER_BATCH + 1}
			FOR UPDATE`;
		const found = z.array(noteWithoutDocument).parse(rows);
		const batch = found.slice(0, NOTES_PER_BATCH);
		const continuing = found.length > NOTES_PER_BATCH;
		await ctx.objects.register(
			batch.map(({ id, title }) => ({ type: NOTE_OBJECT_TYPE, id, title })),
		);
		for (const { id } of batch) {
			await ctx.collab.bind(
				{ type: NOTE_OBJECT_TYPE, id },
				{ read: noteRead.name, edit: noteEdit.name },
			);
			await ctx.sql`UPDATE notes SET has_document = true WHERE id = ${id}`;
		}
		if (continuing) await ctx.enqueue(bindRemainingNoteDocuments, {});
		return { bound: batch.length, continuing };
	},
});
