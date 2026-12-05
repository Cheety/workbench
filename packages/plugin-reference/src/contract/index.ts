import {
	defineEvent,
	defineExtensionPoint,
	defineServiceContract,
} from "@workbench/sdk";
import { z } from "zod";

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

/** The output of the operation `workbench/reference.listNotes`. */
export type NoteList = {
	readonly notes: readonly Note[];
};

export const noteList = z.object({
	notes: z.array(note),
}) satisfies z.ZodType<NoteList>;

/**
 * The channel `workbench/reference.notes` of a workspace: after every
 * mutation that creates or renames a note, it carries a `NotesChanged`.
 */
export const NOTES_CHANNEL = "notes";

export type NotesChanged = {
	readonly noteId: NoteId;
};

export const noteCreated = defineEvent({
	plugin: "workbench/reference",
	name: "NoteCreated",
	version: 1,
	payload: z.object({ noteId: z.string() }),
});

export type NoteTitles = {
	titleFor(text: string): string;
};

export const noteTitles = defineServiceContract<NoteTitles>({
	plugin: "workbench/reference",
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
	plugin: "workbench/reference",
	name: "noteTemplates",
	schema: noteTemplate,
});
