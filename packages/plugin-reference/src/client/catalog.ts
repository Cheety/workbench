import {
	defineClientCatalog,
	shortcut,
	type Translations,
} from "@workbench/sdk/client";
import de from "./messages/de.json";
import en from "./messages/en.json";

export default defineClientCatalog({
	messages: { en, de } satisfies Translations<typeof en>,
	views: [
		{
			id: "overview",
			title: "viewTitle",
			regions: ["main", "topbar", "navigation", "sidebar", "statusBar"],
		},
		{
			id: "summary",
			title: "summaryTitle",
			regions: ["sidebar", "navigation", "main"],
		},
	],
	commands: [
		{
			kind: "operation",
			id: "createNote",
			title: "createNoteCommand",
			shortcut: shortcut("Alt+Shift+N"),
			operation: "createNote",
		},
		{ kind: "client", id: "showSummary", title: "showSummaryCommand" },
	],
	contributions: [{ id: "toolbarEntry", region: "main", place: "toolbar" }],
	settings: [
		{
			key: "noteOrder",
			label: "noteOrder",
			choices: [
				{ value: "newestFirst", label: "noteOrderNewestFirst" },
				{ value: "oldestFirst", label: "noteOrderOldestFirst" },
			],
		},
	],
});
