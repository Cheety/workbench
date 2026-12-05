import {
	LIST_NOTES,
	NOTES_CHANNEL,
	noteList,
	REFERENCE_PLUGIN,
} from "@workbench/plugin-reference/contract";
import type { ShellWorkspace } from "@workbench/sdk/client";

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
