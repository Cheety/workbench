import {
	DATABASE_CAPABILITY,
	definePlugin,
	eventSubscriptionCapability,
	implementService,
	workspaceDeleted,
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
	removeNotesOfDeletedWorkspace,
	renameNote,
} from "./notes.ts";

export default definePlugin({
	manifest: {
		name: "workbench/reference",
		capabilities: [
			DATABASE_CAPABILITY,
			eventSubscriptionCapability(workspaceDeleted),
		],
	},
	rights: [noteCreate, noteRead, noteEdit],
	operations: [createNote, listNotes, renameNote, listNoteTemplates],
	settings: [noteOrder],
	events: [noteCreated],
	subscriptions: [removeNotesOfDeletedWorkspace],
	services: [implementService(noteTitles, noteTitlesOfReference)],
	extensionPoints: [noteTemplates],
});
