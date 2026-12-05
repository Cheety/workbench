import { NOTES_CHANNEL } from "@workbench/plugin-reference/contract";
import type { ShellWorkspace } from "@workbench/sdk/client";

const LISTED_NOTES = 20;

const LIST_NOTES = "workbench/reference.listNotes";

const NOTES = `workbench/reference.${NOTES_CHANNEL}`;

export type ListedNote = {
	readonly id: string;
	readonly title: string;
};

export type LiveNotes =
	| { readonly kind: "loading" }
	| { readonly kind: "listed"; readonly notes: readonly ListedNote[] }
	| { readonly kind: "failed" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function listedNoteOf(value: unknown): ListedNote | undefined {
	if (!isRecord(value)) return undefined;
	const { id, title } = value;
	return typeof id === "string" && typeof title === "string"
		? { id, title }
		: undefined;
}

function listedNotesOf(output: unknown): readonly ListedNote[] {
	if (!isRecord(output) || !Array.isArray(output.notes)) return [];
	return output.notes.flatMap((value: unknown) => {
		const note = listedNoteOf(value);
		return note === undefined ? [] : [note];
	});
}

/**
 * Keeps `show` up to date with the newest notes of the workspace: lists them
 * once the subscription to the notes channel holds and again on each of its
 * messages, ignoring a listing that a later one overtook. Returns the
 * function that stops watching.
 */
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
		workspace.call(LIST_NOTES, { limit: LISTED_NOTES }).then(
			(output) => {
				if (isCurrent()) show({ kind: "listed", notes: listedNotesOf(output) });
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
