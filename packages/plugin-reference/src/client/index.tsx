import {
	type Catalog,
	defineClientPlugin,
	shortcut,
} from "@workbench/sdk/client";
import { useLayout, useMessages } from "@workbench/ui";
import de from "./messages/de.json";
import en from "./messages/en.json";

const MESSAGES = { en, de } satisfies Catalog<typeof en>;

function ReferenceView() {
	const messages = useMessages(MESSAGES);
	const { isCompact } = useLayout();
	if (isCompact) return <p className="text-sm">{messages.viewCompact}</p>;
	return (
		<section className="grid gap-2">
			<h2 className="font-semibold text-2xl">{messages.viewTitle}</h2>
			<p>{messages.viewDescription}</p>
		</section>
	);
}

function SummaryView() {
	const messages = useMessages(MESSAGES);
	const { isCompact } = useLayout();
	if (isCompact) return <p className="text-sm">{messages.summaryCompact}</p>;
	return (
		<section className="grid gap-2">
			<h2 className="font-semibold text-xl">{messages.summaryTitle}</h2>
			<p>{messages.summaryDescription}</p>
		</section>
	);
}

function ToolbarEntry() {
	const messages = useMessages(MESSAGES);
	return <p className="text-sm">{messages.toolbarEntry}</p>;
}

export default defineClientPlugin({
	messages: MESSAGES,
	views: [
		{
			id: "overview",
			title: "viewTitle",
			component: ReferenceView,
			regions: ["main", "topbar", "navigation", "sidebar", "statusBar"],
		},
		{
			id: "summary",
			title: "summaryTitle",
			component: SummaryView,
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
			input: (messages) => ({ title: messages.untitledNote }),
		},
		{
			kind: "client",
			id: "showSummary",
			title: "showSummaryCommand",
			run: ({ openView }) => openView("summary"),
		},
	],
	contributions: [
		{
			id: "toolbarEntry",
			region: "main",
			place: "toolbar",
			component: ToolbarEntry,
		},
	],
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
