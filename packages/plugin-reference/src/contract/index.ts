import {
	defineEvent,
	defineExtensionPoint,
	defineServiceContract,
} from "@workbench/sdk";
import { z } from "zod";

/** The most characters the title of a note has. */
export const MAX_NOTE_TITLE_LENGTH = 200;

export type NoteId = string;

export type Note = {
	readonly id: NoteId;
	readonly title: string;
	readonly createdAt: string;
};

export const noteCreated = defineEvent({
	plugin: "workbench/reference",
	name: "NoteCreated",
	version: 1,
	payload: z.object({ noteId: z.string() }),
});

/** How the reference plugin titles a note. */
export type NoteTitles = {
	/**
	 * The title the reference plugin gives a note on `text`: trimmed, each run
	 * of whitespace as one space, cut to the longest title a note may have;
	 * empty for text of nothing but whitespace.
	 */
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

/** A template for a new note, as a plugin contributes it. */
export const noteTemplate = z.object({
	key: z
		.string()
		.regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
		.max(50),
	title: z.string().trim().min(1).max(MAX_NOTE_TITLE_LENGTH),
}) satisfies z.ZodType<NoteTemplate>;

/** Templates for new notes that other plugins contribute. */
export const noteTemplates = defineExtensionPoint({
	plugin: "workbench/reference",
	name: "noteTemplates",
	schema: noteTemplate,
});
