import {
	defineEvent,
	defineExtensionPoint,
	defineServiceContract,
} from "@workbench/sdk";
import { z } from "zod";

export const REFERENCE_PLUGIN = "workbench/reference";

export const MAX_NOTE_TITLE_LENGTH = 200;

export type NoteId = string;

export type Note = {
	readonly id: NoteId;
	readonly title: string;
	readonly createdAt: string;
};

export const note = z.object({
	id: z.string(),
	title: z.string(),
	createdAt: z.string(),
}) satisfies z.ZodType<Note>;

export const LIST_NOTES = "listNotes";

export type NoteList = {
	readonly notes: readonly Note[];
};

export const noteList = z.object({
	notes: z.array(note),
}) satisfies z.ZodType<NoteList>;

export const NOTES_CHANNEL = "notes";

export const NOTE_OBJECT_TYPE = "note";

/** The name of the Yjs text that holds the body in the collab document of a note. */
export const NOTE_BODY_TEXT = "body";

export type NotesChanged = {
	readonly noteId: NoteId;
};

export const noteCreated = defineEvent({
	plugin: REFERENCE_PLUGIN,
	name: "NoteCreated",
	version: 1,
	payload: z.object({ noteId: z.string() }),
});

export type NoteTitles = {
	titleFor(text: string): string;
};

export const noteTitles = defineServiceContract<NoteTitles>({
	plugin: REFERENCE_PLUGIN,
	name: "NoteTitles",
});

export type NoteTemplate = {
	readonly key: string;
	readonly title: string;
};

export const noteTemplate = z.object({
	key: z
		.string()
		.regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
		.max(50),
	title: z.string().trim().min(1).max(MAX_NOTE_TITLE_LENGTH),
}) satisfies z.ZodType<NoteTemplate>;

export const noteTemplates = defineExtensionPoint({
	plugin: REFERENCE_PLUGIN,
	name: "noteTemplates",
	schema: noteTemplate,
});
