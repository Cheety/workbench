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
import {
	bindNoteDocuments,
	bindRemainingNoteDocuments,
	noteDocumentBind,
} from "./note-documents.ts";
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
	rights: [noteCreate, noteRead, noteEdit, noteDocumentBind],
	operations: [
		createNote,
		listNotes,
		renameNote,
		listNoteTemplates,
		bindNoteDocuments,
	],
	jobs: [bindRemainingNoteDocuments],
	settings: [noteOrder],
	events: [noteCreated],
	subscriptions: [removeNotesOfDeletedWorkspace, projectNoteBody],
	services: [implementService(noteTitles, noteTitlesOfReference)],
	extensionPoints: [noteTemplates],
});
