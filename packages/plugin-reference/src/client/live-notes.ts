import {
	LIST_NOTES,
	NOTE_BODY_TEXT,
	NOTE_OBJECT_TYPE,
	NOTES_CHANNEL,
	noteList,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import type {
	DocumentStatus,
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

export type NoteBody =
	| { readonly kind: "opening" }
	| { readonly kind: "editable"; readonly text: string }
	| { readonly kind: "readable"; readonly text: string }
	| { readonly kind: "unavailable" }
	| { readonly kind: "full" };

export type NoteBodyEditor = {
	readonly change: (shown: string, edited: string) => void;
	readonly close: () => void;
};

function commonPrefixLength(left: string, right: string): number {
	let length = 0;
	while (
		length < left.length &&
		length < right.length &&
		left[length] === right[length]
	)
		length += 1;
	return length;
}

function commonSuffixLength(
	left: string,
	right: string,
	prefix: number,
): number {
	let length = 0;
	while (
		length < left.length - prefix &&
		length < right.length - prefix &&
		left[left.length - 1 - length] === right[right.length - 1 - length]
	)
		length += 1;
	return length;
}

type TextDifference = {
	readonly start: number;
	readonly end: number;
	readonly inserted: string;
};

function differenceOf(before: string, after: string): TextDifference {
	const prefix = commonPrefixLength(before, after);
	const suffix = commonSuffixLength(before, after, prefix);
	return {
		start: prefix,
		end: before.length - suffix,
		inserted: after.slice(prefix, after.length - suffix),
	};
}

function startAfter(index: number, other: TextDifference): number {
	if (index >= other.end)
		return index + other.inserted.length - (other.end - other.start);
	if (index <= other.start) return index;
	return other.start + other.inserted.length;
}

function endAfter(index: number, other: TextDifference): number {
	if (index <= other.start) return index;
	if (index >= other.end)
		return index + other.inserted.length - (other.end - other.start);
	return other.start + other.inserted.length;
}

export function editNoteBody(
	workspace: ShellWorkspace,
	noteId: string,
	show: (body: NoteBody) => void,
): NoteBodyEditor {
	let isEditing = true;
	let status: DocumentStatus | null = null;
	let readBody: (() => string) | null = null;
	const showStatus = () => {
		if (!isEditing || status === null || readBody === null) return;
		switch (status) {
			case "opened":
				show({ kind: "editable", text: readBody() });
				return;
			case "read_only":
				show({ kind: "readable", text: readBody() });
				return;
			case "refused":
			case "ended":
				show({ kind: "unavailable" });
				return;
			case "full":
				show({ kind: "full" });
		}
	};
	show({ kind: "opening" });
	const session = workspace.openDocument(
		{ plugin: REFERENCE_PLUGIN, type: NOTE_OBJECT_TYPE, id: noteId },
		(next) => {
			status = next;
			showStatus();
		},
	);
	const showChange = () => {
		if (status === "opened" || status === "read_only") showStatus();
	};
	let body = session.doc.getText(NOTE_BODY_TEXT);
	body.observe(showChange);
	// The shell replaces `session.doc` once the stored document was replaced,
	// as by a restored Snapshot, so the body is read from the current one.
	const currentBody = () => {
		const current = session.doc.getText(NOTE_BODY_TEXT);
		if (current === body) return current;
		body.unobserve(showChange);
		current.observe(showChange);
		body = current;
		return current;
	};
	readBody = () => currentBody().toString();
	showStatus();
	return {
		change: (shown, edited) => {
			const body = currentBody();
			const edit = differenceOf(shown, edited);
			const other = differenceOf(shown, body.toString());
			const start = startAfter(edit.start, other);
			const end = Math.max(start, endAfter(edit.end, other));
			session.doc.transact(() => {
				body.delete(start, end - start);
				if (edit.inserted !== "") body.insert(start, edit.inserted);
			});
		},
		close: () => {
			isEditing = false;
			body.unobserve(showChange);
			session.close();
		},
	};
}
