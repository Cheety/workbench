import {
	DATABASE_CAPABILITY,
	definePlugin,
	implementService,
} from "@workbench/sdk";
import { noteCreated, noteTemplates, noteTitles } from "./contract/index.ts";
import { noteTitlesOfReference } from "./note-titles.ts";
import {
	createNote,
	listNotes,
	listNoteTemplates,
	noteCreate,
	noteEdit,
	noteOrder,
	noteRead,
	renameNote,
} from "./notes.ts";

export default definePlugin({
	manifest: {
		name: "workbench/reference",
		capabilities: [DATABASE_CAPABILITY],
	},
	rights: [noteCreate, noteRead, noteEdit],
	operations: [createNote, listNotes, renameNote, listNoteTemplates],
	settings: [noteOrder],
	events: [noteCreated],
	services: [implementService(noteTitles, noteTitlesOfReference)],
	extensionPoints: [noteTemplates],
});
