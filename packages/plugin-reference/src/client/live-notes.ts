import {
	LIST_NOTES,
	NOTE_OBJECT_TYPE,
	NOTES_CHANNEL,
	noteList,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import type {
	ObjectPresence,
	PresenceSession,
	PresenceState,
	ShellWorkspace,
} from "@workbench/sdk/client";

const LISTED_NOTES = 20;

const LIST_NOTES_OPERATION = `${REFERENCE_PLUGIN}.${LIST_NOTES}`;

const NOTES = `${REFERENCE_PLUGIN}.${NOTES_CHANNEL}`;

export type ListedNote = {
	readonly id: string;
	readonly title: string;
};

export type LiveNotes =
	| { readonly kind: "loading" }
	| { readonly kind: "listed"; readonly notes: readonly ListedNote[] }
	| { readonly kind: "failed" };

function shownListing(output: unknown): LiveNotes {
	const listing = noteList.safeParse(output);
	return listing.success
		? {
				kind: "listed",
				notes: listing.data.notes.map(({ id, title }) => ({ id, title })),
			}
		: { kind: "failed" };
}

export function watchNotes(
	workspace: ShellWorkspace,
	show: (notes: LiveNotes) => void,
): () => void {
	let latest = 0;
	let isWatching = true;
	const list = () => {
		latest += 1;
		const listing = latest;
		const isCurrent = () => isWatching && listing === latest;
		workspace.call(LIST_NOTES_OPERATION, { limit: LISTED_NOTES }).then(
			(output) => {
				if (isCurrent()) show(shownListing(output));
			},
			() => {
				if (isCurrent()) show({ kind: "failed" });
			},
		);
	};
	show({ kind: "loading" });
	const leave = workspace.subscribe(NOTES, {
		onSubscribed: list,
		onMessage: list,
	});
	return () => {
		isWatching = false;
		leave();
	};
}

export function selectionStateOf(
	start: number | null,
	end: number | null,
): PresenceState {
	const from = start ?? 0;
	const to = end ?? from;
	return { cursor: to, selection: { start: from, end: to } };
}

export function watchNotePresence(
	workspace: ShellWorkspace,
	noteId: string,
	initial: PresenceState,
	show: (present: readonly ObjectPresence[]) => void,
): PresenceSession {
	let isWatching = true;
	const session = workspace.enter(
		{ plugin: REFERENCE_PLUGIN, type: NOTE_OBJECT_TYPE, id: noteId },
		initial,
		(present) => {
			if (isWatching) show(present);
		},
	);
	return {
		update: (state) => {
			if (isWatching) session.update(state);
		},
		leave: () => {
			isWatching = false;
			session.leave();
		},
	};
}
