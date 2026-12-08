import { defineJob, defineOperation, defineRight } from "@workbench/sdk";
import { z } from "zod";
import { NOTE_OBJECT_TYPE, REFERENCE_PLUGIN } from "./contract/index.ts";
import { noteEdit, noteRead } from "./notes.ts";

const BIND_NOTE_DOCUMENTS = "bindNoteDocuments";

const NOTES_PER_BATCH = 100;

const noteWithoutDocument = z.object({ id: z.string(), title: z.string() });

// The notes table admits a blank title, which the object register refuses;
// one such note would fail every batch after it.
function registrableTitle(id: string, title: string): string {
	return title.trim() === "" ? id : title;
}

export const noteDocumentBind = defineRight({
	name: "workbench/reference.note.bind-documents",
	defaultRoles: ["owner"],
});

export const bindRemainingNoteDocuments = defineJob({
	name: "bindRemainingNoteDocuments",
	payload: z.object({}),
	maxAttempts: 3,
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
			batch.map(({ id, title }) => ({
				type: NOTE_OBJECT_TYPE,
				id,
				title: registrableTitle(id, title),
			})),
		);
		for (const { id } of batch)
			await ctx.collab.bind(
				{ type: NOTE_OBJECT_TYPE, id },
				{ read: noteRead.name, edit: noteEdit.name },
			);
		const ids = JSON.stringify(batch.map(({ id }) => id));
		await ctx.sql`
			UPDATE notes SET has_document = true
			WHERE id IN (SELECT jsonb_array_elements_text(${ids}::text::jsonb)::uuid)`;
		if (continuing) await ctx.enqueue(bindRemainingNoteDocuments, {});
		return { bound: batch.length, continuing };
	},
});
