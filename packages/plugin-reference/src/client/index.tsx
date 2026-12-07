import {
	type Catalog,
	defineClientPlugin,
	type ObjectPresence,
	type PresenceSession,
	shortcut,
} from "@workbench/sdk/client";
import {
	Button,
	Input,
	Label,
	useLayout,
	useMessages,
	useShownWorkspace,
} from "@workbench/ui";
import { useEffect, useId, useRef, useState } from "react";
import {
	editNoteBody,
	type ListedNote,
	type LiveNotes,
	type NoteBody,
	type NoteBodyEditor,
	selectionStateOf,
	watchNotePresence,
	watchNotes,
} from "./live-notes.ts";
import de from "./messages/de.json";
import en from "./messages/en.json";

const MESSAGES = { en, de } satisfies Catalog<typeof en>;

function formatPresence(
	template: string,
	{ actor, cursor, selection }: ObjectPresence,
): string {
	return template
		.replace("{actor}", () => actor.id)
		.replace("{cursor}", () => JSON.stringify(cursor))
		.replace("{selection}", () => JSON.stringify(selection));
}

function keyedPresence(present: readonly ObjectPresence[]) {
	const seen = new Map<string, number>();
	return present.map((entry) => {
		const actorKey = `${entry.actor.kind}:${entry.actor.id}`;
		const occurrence = (seen.get(actorKey) ?? 0) + 1;
		seen.set(actorKey, occurrence);
		return {
			key: occurrence === 1 ? actorKey : `${actorKey}#${occurrence}`,
			entry,
		};
	});
}

function NoteBodyField({ noteId }: { readonly noteId: string }) {
	const messages = useMessages(MESSAGES);
	const workspace = useShownWorkspace();
	const bodyId = useId();
	const [body, setBody] = useState<NoteBody>({ kind: "opening" });
	const editorRef = useRef<NoteBodyEditor | null>(null);

	useEffect(() => {
		if (workspace === null) return;
		const editor = editNoteBody(workspace, noteId, setBody);
		editorRef.current = editor;
		return () => {
			editorRef.current = null;
			editor.close();
		};
	}, [workspace, noteId]);

	switch (body.kind) {
		case "opening":
			return <p role="status">{messages.noteBodyOpening}</p>;
		case "unavailable":
			return <p role="status">{messages.noteBodyUnavailable}</p>;
		case "full":
			return <p role="status">{messages.noteBodyFull}</p>;
		case "editable":
		case "readable":
			return (
				<div className="grid gap-1">
					<Label htmlFor={bodyId}>{messages.noteBody}</Label>
					<textarea
						id={bodyId}
						value={body.text}
						rows={4}
						disabled={body.kind === "readable"}
						className="w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-xs disabled:cursor-not-allowed disabled:opacity-50 md:text-sm"
						onChange={(event) =>
							editorRef.current?.change(body.text, event.currentTarget.value)
						}
					/>
				</div>
			);
	}
}

function OpenedNote({
	note,
	onLeave,
}: {
	readonly note: ListedNote;
	readonly onLeave: () => void;
}) {
	const messages = useMessages(MESSAGES);
	const workspace = useShownWorkspace();
	const draftId = useId();
	const [draft, setDraft] = useState(note.title);
	const [present, setPresent] = useState<readonly ObjectPresence[]>([]);
	const sessionRef = useRef<PresenceSession | null>(null);

	useEffect(() => {
		if (workspace === null) {
			setPresent([]);
			return;
		}
		const session = watchNotePresence(
			workspace,
			note.id,
			selectionStateOf(0, 0),
			setPresent,
		);
		sessionRef.current = session;
		return () => {
			sessionRef.current = null;
			session.leave();
		};
	}, [workspace, note.id]);

	const reportSelection = (target: HTMLInputElement) => {
		sessionRef.current?.update(
			selectionStateOf(target.selectionStart, target.selectionEnd),
		);
	};

	return (
		<article
			aria-label={note.title}
			className="grid gap-2 rounded-md border p-3"
		>
			<h3 className="font-semibold">{note.title}</h3>
			<div className="grid gap-1">
				<Label htmlFor={draftId}>{messages.noteDraft}</Label>
				<Input
					id={draftId}
					value={draft}
					onSelect={(event) => reportSelection(event.currentTarget)}
					onKeyUp={(event) => reportSelection(event.currentTarget)}
					onClick={(event) => reportSelection(event.currentTarget)}
					onChange={(event) => {
						setDraft(event.currentTarget.value);
						reportSelection(event.currentTarget);
					}}
				/>
			</div>
			<NoteBodyField noteId={note.id} />
			<ul aria-label={messages.notePresenceTitle} className="grid gap-1">
				{keyedPresence(present).map(({ key, entry }) => (
					<li key={key}>{formatPresence(messages.notePresenceEntry, entry)}</li>
				))}
			</ul>
			<div>
				<Button variant="outline" size="sm" onClick={onLeave}>
					{messages.leaveNote}
				</Button>
			</div>
		</article>
	);
}

function useLiveNotes(): LiveNotes | null {
	const workspace = useShownWorkspace();
	const [notes, setNotes] = useState<LiveNotes | null>(null);
	useEffect(() => {
		if (workspace === null) {
			setNotes(null);
			return;
		}
		return watchNotes(workspace, setNotes);
	}, [workspace]);
	return notes;
}

function NoteList() {
	const messages = useMessages(MESSAGES);
	const workspace = useShownWorkspace();
	const notes = useLiveNotes();
	const [opened, setOpened] = useState<{
		readonly workspace: string;
		readonly noteId: string;
	} | null>(null);

	if (notes === null || workspace === null) return null;
	switch (notes.kind) {
		case "loading":
			return <p role="status">{messages.notesLoading}</p>;
		case "failed":
			return <p role="status">{messages.notesFailed}</p>;
		case "listed": {
			if (notes.notes.length === 0)
				return <p role="status">{messages.notesEmpty}</p>;
			const openedNote =
				opened?.workspace === workspace.id
					? (notes.notes.find((entry) => entry.id === opened.noteId) ?? null)
					: null;
			return (
				<div className="grid gap-3">
					<ul aria-label={messages.notesTitle} className="grid gap-1">
						{notes.notes.map((note) => (
							<li key={note.id}>
								<Button
									variant="ghost"
									size="sm"
									onClick={() =>
										setOpened({ workspace: workspace.id, noteId: note.id })
									}
								>
									{note.title}
								</Button>
							</li>
						))}
					</ul>
					{openedNote === null ? null : (
						<OpenedNote
							key={`${workspace.id}:${openedNote.id}`}
							note={openedNote}
							onLeave={() => setOpened(null)}
						/>
					)}
				</div>
			);
		}
	}
}

function ReferenceView() {
	const messages = useMessages(MESSAGES);
	const { isCompact } = useLayout();
	if (isCompact) return <p className="text-sm">{messages.viewCompact}</p>;
	return (
		<section className="grid gap-2">
			<h2 className="font-semibold text-2xl">{messages.viewTitle}</h2>
			<p>{messages.viewDescription}</p>
			<NoteList />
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
