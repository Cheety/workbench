import {
	defineClientPlugin,
	type ObjectPresence,
	type PresenceSession,
	type ShellWorkspace,
} from "@workbench/sdk/client";
import {
	Button,
	Input,
	Label,
	useLayout,
	useMessages,
	useShownWorkspace,
} from "@workbench/ui";
import { useId, useMemo, useState, useSyncExternalStore } from "react";
import catalog from "./catalog.ts";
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

const OPENING: NoteBody = { kind: "opening" };

/**
 * The body of a note while an editing session on it is open: `subscribe`
 * opens the session and closes it again, `change` edits through the open
 * session and does nothing while none is open.
 */
function noteBodySession(
	workspace: ShellWorkspace,
	noteId: string,
): {
	readonly subscribe: (onChange: () => void) => () => void;
	readonly body: () => NoteBody;
	readonly change: NoteBodyEditor["change"];
} {
	let body = OPENING;
	let editor: NoteBodyEditor | null = null;
	return {
		subscribe: (onChange) => {
			const opened = editNoteBody(workspace, noteId, (shown) => {
				body = shown;
				onChange();
			});
			editor = opened;
			return () => {
				editor = null;
				opened.close();
			};
		},
		body: () => body,
		change: (shown, edited) => editor?.change(shown, edited),
	};
}

function useNoteBody(
	workspace: ShellWorkspace,
	noteId: string,
): {
	readonly body: NoteBody;
	readonly change: NoteBodyEditor["change"];
} {
	const session = useMemo(
		() => noteBodySession(workspace, noteId),
		[workspace, noteId],
	);
	const body = useSyncExternalStore(session.subscribe, session.body);
	return { body, change: session.change };
}

function NoteBodyField({
	workspace,
	noteId,
}: {
	readonly workspace: ShellWorkspace;
	readonly noteId: string;
}) {
	const messages = useMessages(catalog.messages);
	const bodyId = useId();
	const { body, change } = useNoteBody(workspace, noteId);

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
						onChange={(event) => change(body.text, event.currentTarget.value)}
					/>
				</div>
			);
	}
}

const NOBODY_PRESENT: readonly ObjectPresence[] = [];

/**
 * Who is present in a note while the user is: `subscribe` enters the note
 * and leaves it again, `reportSelection` shares the selection while the
 * user is present and does nothing otherwise.
 */
function notePresence(
	workspace: ShellWorkspace,
	noteId: string,
): {
	readonly subscribe: (onChange: () => void) => () => void;
	readonly present: () => readonly ObjectPresence[];
	readonly reportSelection: (target: HTMLInputElement) => void;
} {
	let present = NOBODY_PRESENT;
	let session: PresenceSession | null = null;
	return {
		subscribe: (onChange) => {
			const entered = watchNotePresence(
				workspace,
				noteId,
				selectionStateOf(0, 0),
				(shown) => {
					present = shown;
					onChange();
				},
			);
			session = entered;
			return () => {
				session = null;
				entered.leave();
			};
		},
		present: () => present,
		reportSelection: (target) =>
			session?.update(
				selectionStateOf(target.selectionStart, target.selectionEnd),
			),
	};
}

function useNotePresence(
	workspace: ShellWorkspace,
	noteId: string,
): {
	readonly present: readonly ObjectPresence[];
	readonly reportSelection: (target: HTMLInputElement) => void;
} {
	const presence = useMemo(
		() => notePresence(workspace, noteId),
		[workspace, noteId],
	);
	const present = useSyncExternalStore(presence.subscribe, presence.present);
	return { present, reportSelection: presence.reportSelection };
}

function OpenedNote({
	workspace,
	note,
	onLeave,
}: {
	readonly workspace: ShellWorkspace;
	readonly note: ListedNote;
	readonly onLeave: () => void;
}) {
	const messages = useMessages(catalog.messages);
	const draftId = useId();
	const [draft, setDraft] = useState(note.title);
	const { present, reportSelection } = useNotePresence(workspace, note.id);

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
			<NoteBodyField workspace={workspace} noteId={note.id} />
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

const LOADING: LiveNotes = { kind: "loading" };

/**
 * The notes of one workspace, watched while subscribed. A new workspace gets
 * new live notes, so the notes of the previous workspace never show while
 * those of the shown one load.
 */
function liveNotesOf(workspace: ShellWorkspace): {
	readonly subscribe: (onChange: () => void) => () => void;
	readonly notes: () => LiveNotes;
} {
	let notes = LOADING;
	return {
		subscribe: (onChange) =>
			watchNotes(workspace, (shown) => {
				notes = shown;
				onChange();
			}),
		notes: () => notes,
	};
}

const NO_WORKSPACE = {
	subscribe: () => () => {},
	notes: () => null,
};

function useLiveNotes(workspace: ShellWorkspace | null): LiveNotes | null {
	const live = useMemo(
		() => (workspace === null ? NO_WORKSPACE : liveNotesOf(workspace)),
		[workspace],
	);
	return useSyncExternalStore(live.subscribe, live.notes);
}

function NoteList() {
	const messages = useMessages(catalog.messages);
	const workspace = useShownWorkspace();
	const notes = useLiveNotes(workspace);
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
							workspace={workspace}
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
	const messages = useMessages(catalog.messages);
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
	const messages = useMessages(catalog.messages);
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
	const messages = useMessages(catalog.messages);
	return <p className="text-sm">{messages.toolbarEntry}</p>;
}

export default defineClientPlugin(catalog, {
	views: { overview: ReferenceView, summary: SummaryView },
	commands: {
		createNote: { input: (messages) => ({ title: messages.untitledNote }) },
		showSummary: { run: ({ openView }) => openView("summary") },
	},
	contributions: { toolbarEntry: ToolbarEntry },
});
