import {
	collabDocumentChanged,
	DATABASE_CAPABILITY,
	definePlugin,
	eventSubscriptionCapability,
	implementService,
	workspaceDeleted,
} from "@workbench/sdk";
import {
	noteCreated,
	noteTemplates,
	noteTitles,
	REFERENCE_PLUGIN,
} from "./contract/index.ts";
import { noteTitlesOfReference } from "./note-titles.ts";
import {
	createNote,
	listNotes,
	listNoteTemplates,
	noteCreate,
	noteEdit,
	noteOrder,
	noteRead,
	projectNoteBody,
	removeNotesOfDeletedWorkspace,
	renameNote,
} from "./notes.ts";

export default definePlugin({
	manifest: {
		name: REFERENCE_PLUGIN,
		capabilities: [
			DATABASE_CAPABILITY,
			eventSubscriptionCapability(workspaceDeleted),
			eventSubscriptionCapability(collabDocumentChanged),
		],
	},
	rights: [noteCreate, noteRead, noteEdit],
	operations: [createNote, listNotes, renameNote, listNoteTemplates],
	settings: [noteOrder],
	events: [noteCreated],
	subscriptions: [removeNotesOfDeletedWorkspace, projectNoteBody],
	services: [implementService(noteTitles, noteTitlesOfReference)],
	extensionPoints: [noteTemplates],
});
